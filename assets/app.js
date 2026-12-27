/* ことばカード —— 手机刷卡 + 遗忘曲线排期
 *
 * 数据：cards/ja.json、cards/en.json（卡片内容）+ review/log.tsv（复习记录）
 * 每张卡的阶段 / 到期日 = 从「录入日」开始，按时间顺序重放复习记录得到（规则见 README 第 3 节）。
 * 手机上的评分先存在浏览器 localStorage（待同步），导出粘贴进 log.tsv 推送后自动清掉。
 * 控制台命令：LL.help()
 */
'use strict';
(() => {
  // ================= 配置 =================
  const DEFAULTS = Object.freeze({
    intervals: [0, 1, 3, 7, 14, 30, 60, 120], // 下标 = 阶段 S0..S7（天），与 README 3.1 间隔表保持一致
    sessionLimit: 20,                          // README 3.3：单次复习默认最多 20 条
    requeueGap: 4,                             // 「忘了」的卡在本轮隔几张后再出现一次（不计入记录）
  });
  const DONE = 8; // 阶段 8 = 毕业 ✓
  const FILES = { ja: 'cards/ja.json', en: 'cards/en.json', log: 'review/log.tsv' };
  const FALLBACK_REPO = 'wakakap/learning_language_notes';
  const KEY = { cfg: 'll.config', pending: 'll.pending', cache: 'll.cache' };

  const TYPE_COLOR = {
    表达: '#E0674B', 语法: '#4D6BFE', 词汇: '#13A08E', 辨析: '#E0A21B',
    读音: '#C2569B', 例句: '#7A61D6', 其他: '#7C818C',
  };
  const ASK = {
    ja: { 表达: '用日语怎么说？', 例句: '用日语怎么说？', 词汇: '意思和用法？', 语法: '意思和接续？', 辨析: '怎么区分？', 读音: '怎么读？', 其他: '想一想' },
    en: { 表达: '用英语怎么说？', 例句: '用英语怎么说？', 词汇: '意思和用法？', 语法: '意思和用法？', 辨析: '怎么区分？', 读音: '怎么读？', 其他: '想一想' },
  };
  const STAMP = { 0: 'no', 1: 'mid', 2: 'yes', 3: 'easy' };

  // ================= 小工具 =================
  const $ = (s) => document.querySelector(s);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 隐私模式等 */ } },
  };
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const stamp = (d) => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const today = () => ymd(new Date());
  const dayNum = (s) => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
  const addDays = (s, n) => {
    const t = new Date((dayNum(s) + n) * 864e5);
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  };
  const fmtDate = (s) => `${+s.slice(5, 7)}月${+s.slice(8, 10)}日`;
  const byTime = (a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0);
  const logKey = (r) => `${r.t}|${r.id}`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plain = (s) => String(s ?? '').replace(/\*\*/g, '').replace(/\{([^{}|]+)\|[^{}]+\}/g, '$1');
  // 卡片里的简易标记：**重点** → 高亮，{漢字|かんじ} → 注音，换行 → <br>
  const md = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\{([^{}|]+)\|([^{}]+)\}/g, '<ruby>$1<rt>$2</rt></ruby>')
    .replace(/\n/g, '<br>');
  const hasKana = (s) => /[\u3040-\u30ff]/.test(s);
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const haptic = (ms = 8) => { try { navigator.vibrate && navigator.vibrate(ms); } catch { /* iOS 不支持 */ } };

  // ================= 状态 =================
  let cfg = loadCfg();
  let cards = [];
  let byId = new Map();
  let repoLog = [];
  let pending = store.get(KEY.pending, []);
  let states = new Map();
  let S = null;          // 当前这一轮
  let els = [];          // 叠放中的卡片元素：els[0] 在最上面
  let history = [];      // 撤销用
  let loadedAt = 0;
  let offline = false;

  const stageEl = $('#stage');
  const dockEl = $('#dock');
  const sheetEl = $('#sheet');
  const gradeBtns = [...document.querySelectorAll('#grades button')];

  function loadCfg() {
    const c = { ...DEFAULTS, ...store.get(KEY.cfg, {}) };
    if (!Array.isArray(c.intervals) || c.intervals.length !== DEFAULTS.intervals.length) c.intervals = [...DEFAULTS.intervals];
    return c;
  }
  const iv = (stage) => cfg.intervals[stage] ?? DEFAULTS.intervals[stage];
  const savePending = () => store.set(KEY.pending, pending);
  const allLog = () => repoLog.concat(pending);
  const isLeech = (s) => s.lapses >= 3;

  // ================= 数据加载 =================
  async function getText(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${url.split('?')[0]}：HTTP ${r.status}`);
    return r.text();
  }
  async function getJSON(url) {
    const t = await getText(url);
    try { return JSON.parse(t); } catch (e) {
      const err = new Error(`${url.split('?')[0]} 格式有误：${e.message}`);
      err.parse = true;
      throw err;
    }
  }

  async function load() {
    const q = `?t=${Date.now()}`;
    let data;
    try {
      const [ja, en, log] = await Promise.all([
        getJSON(FILES.ja + q),
        getJSON(FILES.en + q).catch((e) => { if (e.parse) throw e; return []; }),
        getText(FILES.log + q).catch(() => ''),
      ]);
      data = { ja, en, log, at: Date.now() };
      store.set(KEY.cache, data);
      offline = false;
    } catch (err) {
      console.error('[LL]', err);
      data = store.get(KEY.cache, null);
      if (!data) { showFatal(err); return; }
      offline = true;
      toast(err.parse ? `${err.message}（暂用上次的缓存）` : '网络不可用，使用上次缓存的卡片', 4200);
    }
    ingest(data);
  }

  function ingest(data) {
    loadedAt = data.at || Date.now();
    cards = [];
    byId = new Map();
    for (const [lang, list] of [['ja', data.ja], ['en', data.en]]) {
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        if (!c || !c.id || c.front == null || c.back == null) { console.warn('[LL] 跳过不完整的卡片', c); continue; }
        if (byId.has(c.id)) { console.warn('[LL] 重复的 ID，已跳过', c.id); continue; }
        const card = {
          ...c,
          lang: c.lang || lang,
          type: c.type || '其他',
          tags: Array.isArray(c.tags) ? c.tags : c.tags ? [c.tags] : [],
          examples: Array.isArray(c.examples) ? c.examples : [],
        };
        cards.push(card);
        byId.set(card.id, card);
      }
    }
    repoLog = parseLog(data.log || '');
    // 仓库里已有的记录 = 已同步，从手机待同步列表里去掉
    const keys = new Set(repoLog.map(logKey));
    const before = pending.length;
    pending = pending.filter((r) => !keys.has(logKey(r)));
    if (pending.length !== before) { savePending(); toast(`已同步 ${before - pending.length} 条记录 ✓`); }
    rebuild();
    startReview();
  }

  function parseLog(text) {
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const [t = '', id = '', g = '', via = ''] = raw.split('\t').map((x) => x.trim());
      if (!/^\d{4}-\d{2}-\d{2}/.test(t)) continue; // 表头或无效行
      const gi = Number(g);
      if (!id || !Number.isInteger(gi) || gi < 0 || gi > 3) continue;
      out.push({ t, id, g: gi, via });
    }
    return out;
  }
  const toTSV = (list) => list.map((r) => [r.t, r.id, r.g, r.via || 'card'].join('\t')).join('\n');

  // ================= 排期（README 第 3 节） =================
  function nextStage(stage, g) {
    if (g === 0) return 1;                       // 忘了：退回 S1
    if (g === 1) return Math.min(stage, DONE);   // 模糊：阶段不变
    return Math.min(stage + (g === 3 ? 2 : 1), DONE); // 记得 +1 / 轻松 +2
  }
  function freshState(card) {
    const added = card.added || today();
    return { stage: 1, last: added, due: addDays(added, iv(1)), reviews: 0, lapses: 0 };
  }
  function applyReview(s, r) {
    const before = s.stage;
    const day = r.t.slice(0, 10);
    s.stage = nextStage(s.stage, r.g);
    s.reviews += 1;
    if (r.g === 0) s.lapses += 1;
    s.last = day;
    s.due = s.stage >= DONE ? null : addDays(day, iv(s.stage)); // 逾期不惩罚：从复习当天起算
    return before;
  }
  function rebuild() {
    states = new Map(cards.map((c) => [c.id, freshState(c)]));
    for (const r of allLog().sort(byTime)) {
      const s = states.get(r.id);
      if (s) applyReview(s, r);
    }
  }
  // 到期列表，按 README 3.3 优先级：难点 > 低阶段 > 逾期久 > 日语
  function dueList() {
    const t = today();
    const tn = dayNum(t);
    return cards
      .filter((c) => !c.suspend)
      .map((c) => ({ c, s: states.get(c.id) }))
      .filter(({ s }) => s.stage < DONE && s.due <= t)
      .sort((a, b) =>
        (isLeech(b.s) - isLeech(a.s)) ||
        (a.s.stage - b.s.stage) ||
        ((tn - dayNum(b.s.due)) - (tn - dayNum(a.s.due))) ||
        ((a.c.lang === 'ja' ? 0 : 1) - (b.c.lang === 'ja' ? 0 : 1)) ||
        a.c.id.localeCompare(b.c.id));
  }
  function nextDue() {
    let min = null;
    for (const c of cards) {
      const s = states.get(c.id);
      if (c.suspend || s.stage >= DONE) continue;
      if (!min || s.due < min) min = s.due;
    }
    if (!min) return null;
    const n = cards.filter((c) => !c.suspend && states.get(c.id).due === min).length;
    return { date: min, n };
  }
  const ivLabel = (stage) => {
    if (stage >= DONE) return '毕业';
    const d = iv(stage);
    return d < 30 ? `${d}天` : `${Math.round(d / 30)}个月`;
  };

  // ================= 一轮 =================
  function startReview() {
    const list = dueList().slice(0, cfg.sessionLimit);
    S = { mode: 'review', day: today(), queue: list.map(({ c }) => ({ id: c.id, again: false })), i: 0, total: list.length, done: 0, good: 0 };
    history = [];
    closeSheet();
    renderStack();
  }
  function startPractice(filter = {}) {
    const any = (v) => [].concat(v);
    let pool = cards.filter((c) => !c.suspend);
    if (filter.lang) pool = pool.filter((c) => any(filter.lang).includes(c.lang));
    if (filter.type) pool = pool.filter((c) => any(filter.type).includes(c.type));
    if (filter.tag) pool = pool.filter((c) => c.tags.some((t) => any(filter.tag).includes(t)));
    if (filter.ids) pool = pool.filter((c) => filter.ids.includes(c.id));
    shuffle(pool);
    if (filter.limit) pool = pool.slice(0, filter.limit);
    S = { mode: 'practice', day: today(), queue: pool.map((c) => ({ id: c.id, again: false })), i: 0, total: pool.length, done: 0, good: 0 };
    history = [];
    closeSheet();
    renderStack();
  }

  function grade(g) {
    const item = S.queue[S.i];
    const s = states.get(item.id);
    history.push({ queue: S.queue.slice(), i: S.i, done: S.done, good: S.good, pendingLen: pending.length, id: item.id, prev: s && { ...s }, g });
    if (history.length > 60) history.shift();

    if (!item.again) {
      S.done += 1;
      if (g >= 2) S.good += 1;
      if (S.mode === 'review') {
        const r = { t: stamp(new Date()), id: item.id, g, via: 'card' };
        pending.push(r);
        savePending();
        applyReview(s, r);
      }
    }
    if (g === 0) { // 本轮稍后再看一次（不计入记录，相当于 S0 当场重温）
      const pos = Math.min(S.i + 1 + cfg.requeueGap, S.queue.length);
      S.queue.splice(pos, 0, { id: item.id, again: true });
    }
    S.i += 1;
  }

  function undo() {
    const h = history.pop();
    if (!h) return;
    S.queue = h.queue; S.i = h.i; S.done = h.done; S.good = h.good;
    if (pending.length > h.pendingLen) { pending.length = h.pendingLen; savePending(); }
    if (h.prev) states.set(h.id, h.prev);
    renderStack({ undoGrade: h.g });
    haptic(6);
  }

  // ================= 渲染 =================
  const accentOf = (c) => TYPE_COLOR[c.type] || TYPE_COLOR.其他;
  const askOf = (c) => c.ask || (ASK[c.lang] || ASK.ja)[c.type] || '想一想';
  const langOf = (text, c) => (hasKana(text) ? 'ja' : c.lang === 'en' && /[a-z]{2}/i.test(plain(text)) ? 'en' : 'zh-CN');
  const sizeOf = (text) => { const n = plain(text).replace(/\s/g, '').length; return n <= 6 ? 'xl' : n <= 13 ? 'l' : n <= 26 ? 'm' : 's'; };

  function metaHTML(c, s, item) {
    const filled = s.stage >= DONE ? 7 : Math.min(s.stage, 7);
    const dots = Array.from({ length: 7 }, (_, k) => `<i class="${k < filled ? 'on' : ''}"></i>`).join('');
    const flags = [
      item.again ? '<span class="chip flag">重温 · 不计入</span>' : '',
      !item.again && isLeech(s) ? '<span class="chip leech">难点</span>' : '',
      !item.again && s.reviews === 0 ? '<span class="chip flag">新</span>' : '',
    ].join('');
    return `<div class="meta"><span class="chip">${esc(c.type)}</span>${flags}<span class="tags">${esc(c.tags.slice(0, 2).join(' · '))}</span>
      <span class="right"><span class="dots" title="阶段 S${Math.min(s.stage, 7)}">${dots}</span><span class="cid">${esc(c.id)}</span></span></div>`;
  }

  function buildCard(item) {
    const c = byId.get(item.id);
    const s = states.get(item.id);
    const el = document.createElement('article');
    el.className = 'card';
    el._item = item;
    el.style.setProperty('--accent', accentOf(c));
    const meta = metaHTML(c, s, item);
    const wrong = [].concat(c.wrong || []).filter(Boolean);
    const exLang = c.lang === 'en' ? 'en' : 'ja';
    el.innerHTML = `
      <div class="inner">
        <div class="face front">
          ${meta}
          <div class="ask">${esc(askOf(c))}</div>
          <div class="q-wrap"><div class="q ${sizeOf(c.front)}" lang="${langOf(c.front, c)}">${md(c.front)}</div></div>
          <div class="hint">轻点翻面</div>
        </div>
        <div class="face back" hidden>
          ${meta}
          <div class="scroll">
            <div class="q-mini" lang="${langOf(c.front, c)}">${md(c.front)}</div>
            <div class="a ${sizeOf(c.back)}" lang="${langOf(c.back, c)}">${md(c.back)}</div>
            ${c.note ? `<div class="sec"><h4>要点</h4><div class="note" lang="zh-CN">${md(c.note)}</div></div>` : ''}
            ${wrong.length ? `<div class="sec"><h4>易错</h4><ul class="wrong">${wrong.map((w) => `<li lang="${langOf(w, c)}"><span>${md(w)}</span></li>`).join('')}</ul></div>` : ''}
            ${c.examples.length ? `<div class="sec"><h4>例句</h4><ol class="ex">${c.examples.map((e) => {
              const [sen, tr] = Array.isArray(e) ? e : [e.s ?? e.ja ?? e.en ?? '', e.t ?? e.zh ?? ''];
              return `<li><p class="s" lang="${exLang}">${md(sen)}</p>${tr ? `<p class="t" lang="zh-CN">${md(tr)}</p>` : ''}</li>`;
            }).join('')}</ol></div>` : ''}
          </div>
        </div>
        <div class="ring yes"></div><div class="ring no"></div>
        <div class="stamp yes">记得</div><div class="stamp no">忘了</div>
        <div class="stamp mid">模糊</div><div class="stamp easy">轻松</div>
      </div>`;
    return el;
  }

  function clearStage() {
    stageEl.querySelectorAll('.card:not(.leaving), .end, .loading').forEach((e) => e.remove());
    els = [];
  }

  function renderStack(opts = {}) {
    clearStage();
    for (let k = 0; k < 3; k++) {
      const item = S.queue[S.i + k];
      if (!item) break;
      const el = buildCard(item);
      el.dataset.pos = k;
      stageEl.appendChild(el);
      els.push(el);
    }
    if (!els.length) { showEnd(); return; }
    if (opts.undoGrade != null) {
      // 撤销：把卡从它飞走的方向拉回来，直接显示背面
      const el = els[0];
      showBack(el);
      const [x, y, r] = offscreen(opts.undoGrade);
      el.classList.add('dragging');
      el.style.transform = `translate3d(${x}px,${y}px,0) rotate(${r}deg)`;
      void el.offsetWidth;
      el.classList.remove('dragging');
      el.classList.add('spring');
      el.style.transform = '';
      setTimeout(() => el.classList.remove('spring'), 600);
      setDock('back');
    } else {
      setDock('front');
    }
    afterChange();
  }

  // 一张飞走后，复用还在的元素，只补新的那张
  function reconcile() {
    const want = [0, 1, 2].map((k) => S.queue[S.i + k]).filter(Boolean);
    const next = want.map((item, k) => {
      let el = els.find((e) => e._item === item);
      if (!el) {
        el = buildCard(item);
        el.classList.add('incoming');
        el.dataset.pos = k;
        stageEl.appendChild(el);
        void el.offsetWidth;
        el.classList.remove('incoming');
      }
      el.dataset.pos = k;
      return el;
    });
    els.filter((e) => !next.includes(e)).forEach((e) => e.remove());
    els = next;
  }

  function afterChange() {
    const top = els[0];
    document.documentElement.style.setProperty('--glow', top ? accentOf(byId.get(top._item.id)) : '#8B867A');
    updateChrome();
  }

  function updateChrome() {
    const total = S ? S.total : 0;
    const done = S ? Math.min(S.done, total) : 0;
    $('#count').textContent = total ? `${done} / ${total}` : '';
    $('#bar').style.transform = `scaleX(${total ? done / total : 0})`;
    $('#mode').textContent = S && S.mode === 'practice' ? '练习' : '复习';
    $('#undo').disabled = !history.length;
    $('#menuBtn').classList.toggle('dot', pending.length > 0);
  }

  function setDock(state) {
    dockEl.dataset.state = state;
    if (state === 'back') updateGradeLabels();
  }
  function updateGradeLabels() {
    const item = S && S.queue[S.i];
    if (!item) return;
    const counted = S.mode === 'review' && !item.again;
    const s = states.get(item.id);
    for (const btn of gradeBtns) {
      const g = +btn.dataset.g;
      btn.querySelector('small').textContent = counted ? ivLabel(nextStage(s.stage, g)) : g === 0 ? '稍后再看' : '不计入';
    }
  }

  function showEnd() {
    clearStage();
    setDock('none');
    const t = today();
    let html;
    if (S.mode === 'review' && S.total === 0) {
      const nd = nextDue();
      html = `<div class="end">
        <div class="end-jp" lang="ja">今日はお休み</div>
        <p class="end-zh">今天没有到期的卡</p>
        ${nd ? `<p class="end-sub">下一批：${fmtDate(nd.date)} · ${nd.n} 张</p>` : ''}
        <div class="end-actions"><button class="btn" data-act="practice">自由练习</button></div>
      </div>`;
    } else {
      const remain = S.mode === 'review' ? dueList().length : 0;
      const tmr = addDays(t, 1);
      const tomorrow = cards.filter((c) => { const s = states.get(c.id); return !c.suspend && s.stage < DONE && s.due <= tmr; }).length;
      const rate = S.done ? Math.round((S.good / S.done) * 100) : 0;
      const practice = S.mode === 'practice';
      html = `<div class="end">
        <div class="end-jp" lang="ja">${practice ? 'いい練習でした' : 'おつかれさま'}</div>
        <p class="end-zh">${practice ? '练习结束（不计入进度）' : '这一组复习完成了'}</p>
        <div class="end-stats">
          <div><b>${S.done}</b><span>张</span></div>
          <div><b>${rate}%</b><span>记得</span></div>
          ${practice ? '' : `<div><b>${tomorrow}</b><span>明天待复习</span></div>`}
        </div>
        <div class="end-actions">
          ${remain ? `<button class="btn primary" data-act="more">再来一组 · 还剩 ${remain} 张</button>` : ''}
          ${practice ? '<button class="btn" data-act="review">回到今日复习</button>' : ''}
          <button class="btn" data-act="practice">自由练习</button>
        </div>
        ${pending.length ? `<button class="end-sync" data-act="menu">手机上有 ${pending.length} 条记录待同步 →</button>` : ''}
      </div>`;
    }
    stageEl.insertAdjacentHTML('beforeend', html);
    afterChange();
  }

  function showFatal(err) {
    clearStage();
    setDock('none');
    stageEl.insertAdjacentHTML('beforeend', `<div class="end">
      <div class="end-jp" lang="ja">読み込めません</div>
      <p class="end-zh">卡片数据加载失败</p>
      <p class="err">${esc(err && err.message)}</p>
      <div class="end-actions"><button class="btn" data-act="reload">重试</button></div>
    </div>`);
  }

  // ================= 翻面 =================
  function showBack(el) {
    el.querySelector('.front').hidden = true;
    el.querySelector('.back').hidden = false;
    el._flipped = true;
  }
  function flip(el) {
    if (!el || el._flipped || el._flipping) return;
    setDock('back');
    if (reduceMotion || !el.animate) { showBack(el); return; }
    el._flipping = true;
    const inner = el.querySelector('.inner');
    const a1 = inner.animate([{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(90deg)' }], { duration: 150, easing: 'cubic-bezier(.5,0,.9,.5)' });
    a1.onfinish = () => {
      showBack(el);
      const a2 = inner.animate([{ transform: 'rotateY(-90deg)' }, { transform: 'rotateY(0deg)' }], { duration: 280, easing: 'cubic-bezier(.15,.8,.3,1)' });
      a2.onfinish = () => { el._flipping = false; };
    };
  }

  // ================= 甩出 =================
  function offscreen(g, from = {}) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (g === 0) return [-w * 1.3, (from.dy || 0) * 0.4 + 30, -24];
    if (g === 2) return [w * 1.3, (from.dy || 0) * 0.4 + 30, 24];
    if (g === 1) return [(from.dx || 0), h * 0.9, -6];
    return [(from.dx || 0), -h * 0.9, 6];
  }
  function throwCard(g, from = {}) {
    const el = els[0];
    if (!el || el._leaving || !el._flipped) return;
    el._leaving = true;
    els.shift();
    el.classList.remove('dragging', 'spring');
    el.classList.add('leaving');
    for (const k of ['yes', 'no', 'mid', 'easy']) el.style.setProperty(`--o-${k}`, STAMP[g] === k ? 1 : 0);
    const [x, y, r] = offscreen(g, from);
    requestAnimationFrame(() => {
      el.style.transform = `translate3d(${x}px,${y}px,0) rotate(${r}deg)`;
      el.style.opacity = '0';
    });
    setTimeout(() => el.remove(), 420);
    haptic(g === 0 ? 14 : 8);

    grade(g);
    reconcile();
    if (els.length) { setDock('front'); afterChange(); } else { setDock('none'); setTimeout(showEnd, 240); updateChrome(); }
  }

  // ================= 手势 =================
  let D = null;
  stageEl.addEventListener('pointerdown', (e) => {
    const el = els[0];
    if (!el || el._leaving || !el.contains(e.target) || (e.button && e.button !== 0)) return;
    D = { el, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, pts: [[e.clientX, e.timeStamp]], decided: false, active: false, over: false, raf: 0 };
  });
  window.addEventListener('pointermove', (e) => {
    if (!D || e.pointerId !== D.id) return;
    const dx = e.clientX - D.x0;
    const dy = e.clientY - D.y0;
    if (!D.decided) {
      if (Math.hypot(dx, dy) < 8) return;
      D.decided = true;
      if (Math.abs(dy) > Math.abs(dx)) { D = null; return; } // 竖向：交给滚动
      D.active = true;
      D.el.classList.remove('spring');
      D.el.classList.add('dragging');
      try { D.el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    D.dx = dx; D.dy = dy;
    D.pts.push([e.clientX, e.timeStamp]);
    if (D.pts.length > 6) D.pts.shift();
    if (!D.raf) D.raf = requestAnimationFrame(paint);
  }, { passive: true });
  window.addEventListener('pointerup', (e) => endDrag(e, false));
  window.addEventListener('pointercancel', (e) => endDrag(e, true));

  function paint() {
    if (!D) return;
    D.raf = 0;
    const { el } = D;
    const k = el._flipped ? 1 : 0.25; // 正面：有阻尼，只是提示
    const x = D.dx * k;
    const y = D.dy * k * 0.3;
    el.style.transform = `translate3d(${x}px,${y}px,0) rotate(${x * 0.04}deg)`;
    if (el._flipped) {
      const p = Math.min(Math.abs(x) / 110, 1);
      el.style.setProperty('--o-yes', x > 0 ? p : 0);
      el.style.setProperty('--o-no', x < 0 ? p : 0);
      const over = Math.abs(x) > stageEl.clientWidth * 0.28;
      if (over !== D.over) { D.over = over; if (over) haptic(6); }
    }
  }

  function springBack(el) {
    el.classList.remove('dragging');
    el.classList.add('spring');
    el.style.transform = '';
    el.style.setProperty('--o-yes', 0);
    el.style.setProperty('--o-no', 0);
    setTimeout(() => el.classList.remove('spring'), 600);
  }

  function endDrag(e, cancelled) {
    if (!D || e.pointerId !== D.id) return;
    const d = D;
    D = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    const el = d.el;
    if (!d.active) {
      if (!cancelled && !d.decided && !el._flipped) flip(el); // 轻点 = 翻面
      return;
    }
    if (cancelled) { springBack(el); return; }
    const a = d.pts[0];
    const b = d.pts[d.pts.length - 1];
    const v = b[1] > a[1] ? (b[0] - a[0]) / (b[1] - a[1]) : 0; // px/ms
    const w = stageEl.clientWidth;
    if (el._flipped) {
      const far = Math.abs(d.dx) > w * 0.28;
      const flick = Math.abs(v) > 0.55 && Math.sign(v) === Math.sign(d.dx) && Math.abs(d.dx) > 30;
      if (far || flick) { throwCard(d.dx > 0 ? 2 : 0, d); return; }
      springBack(el);
    } else {
      springBack(el);
      if (Math.abs(d.dx) > 70) flip(el); // 正面划一下也能翻
    }
  }

  // ================= 按钮 / 键盘 =================
  $('#reveal').addEventListener('click', () => flip(els[0]));
  gradeBtns.forEach((b) => b.addEventListener('click', () => throwCard(+b.dataset.g)));
  $('#undo').addEventListener('click', undo);
  $('#menuBtn').addEventListener('click', openSheet);

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'more' || act === 'review') startReview();
    else if (act === 'practice') startPractice();
    else if (act === 'menu') openSheet();
    else if (act === 'close') closeSheet();
    else if (act === 'copy') copyPending();
    else if (act === 'share') sharePending();
    else if (act === 'reload') { closeSheet(); load(); }
  });

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !S) return;
    if (!sheetEl.hidden) { if (e.key === 'Escape') closeSheet(); return; }
    const el = els[0];
    const k = e.key;
    if (k === ' ' || k === 'Enter') { e.preventDefault(); if (el && !el._flipped) flip(el); return; }
    if (k === 'z' || k === 'Backspace') { undo(); return; }
    const map = { ArrowLeft: 0, ArrowDown: 1, ArrowRight: 2, ArrowUp: 3, 1: 0, 2: 1, 3: 2, 4: 3 };
    if (k in map && el) {
      e.preventDefault();
      if (!el._flipped) flip(el); else throwCard(map[k]);
    }
  });

  document.addEventListener('visibilitychange', () => {
    // 隔天再打开：如果这一轮已结束，自动换成今天的到期卡
    if (document.visibilityState === 'visible' && S && S.day !== today() && !S.queue[S.i]) startReview();
  });

  // ================= 菜单 / 同步 =================
  function repoPath() {
    const host = location.hostname;
    if (host.endsWith('.github.io')) {
      const owner = host.split('.')[0];
      const repo = location.pathname.split('/').filter(Boolean)[0] || host;
      return `${owner}/${repo}`;
    }
    return FALLBACK_REPO;
  }

  function openSheet() {
    const active = cards.filter((c) => !c.suspend);
    const done = active.filter((c) => states.get(c.id).stage >= DONE).length;
    const leech = active.filter((c) => isLeech(states.get(c.id))).length;
    $('#sheetStats').innerHTML = [
      [active.length, '卡片'], [dueList().length, '今日到期'], [leech, '难点'], [done, '已毕业'],
    ].map(([n, l]) => `<div><b>${n}</b><span>${l}</span></div>`).join('');

    const n = pending.length;
    $('#syncText').textContent = n ? `手机上有 ${n} 条复习记录还没写进仓库。` : '所有记录都已同步 ✓';
    $('#syncRow').hidden = !n;
    $('#shareBtn').hidden = !navigator.share;
    $('#editLink').href = `https://github.com/${repoPath()}/edit/main/${FILES.log}`;
    const at = new Date(loadedAt);
    $('#dataInfo').textContent = loadedAt ? `数据${offline ? '（离线缓存）' : ''}：${at.getMonth() + 1}/${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}` : '';

    sheetEl.hidden = false;
    requestAnimationFrame(() => requestAnimationFrame(() => sheetEl.classList.add('open')));
  }
  function closeSheet() {
    if (sheetEl.hidden) return;
    sheetEl.classList.remove('open');
    setTimeout(() => { sheetEl.hidden = true; }, 380);
  }

  async function copyPending() {
    const text = toTSV(pending);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      try { document.execCommand('copy'); } catch { /* ignore */ }
      ta.remove();
    }
    toast(`已复制 ${pending.length} 条记录`);
  }
  async function sharePending() {
    const text = toTSV(pending);
    if (!text || !navigator.share) return;
    try { await navigator.share({ text }); } catch { /* 用户取消 */ }
  }

  let toastTimer = 0;
  function toast(msg, ms = 2400) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ================= 控制台 API =================
  const API = {
    help() {
      console.log([
        'LL.review()                 重新开始今日复习',
        'LL.practice({type, tag, lang, ids, limit})  自由练习（不计入），例：LL.practice({type:"读音"})',
        'LL.due()                    列出今日到期（按优先级）',
        'LL.state("J-0001")          某张卡的阶段 / 到期 / 遗忘次数',
        'LL.stats()                  各阶段、各类型记住率（README 第 5 节调参用）',
        'LL.pending()                待同步记录（TSV 文本）',
        'LL.copyPending()            复制待同步记录',
        'LL.clearPending()           清空本机待同步记录（确认已写进仓库后再用）',
        'LL.config()                 查看参数；LL.config({sessionLimit: 30}) 修改（只存在本机）',
        'LL.resetConfig()            恢复默认参数',
        'LL.reload()                 重新拉取卡片和记录',
        'LL.cards / LL.log           原始数据',
      ].join('\n'));
    },
    review: () => startReview(),
    practice: (f) => startPractice(f),
    due() {
      const rows = dueList().map(({ c, s }) => ({ id: c.id, type: c.type, front: plain(c.front), stage: s.stage, due: s.due, lapses: s.lapses }));
      console.table(rows);
      return rows;
    },
    state: (id) => (states.has(id) ? { ...states.get(id) } : null),
    stats() {
      const st = new Map(cards.map((c) => [c.id, freshState(c)]));
      const byStage = {};
      const byType = {};
      const add = (o, k, ok) => { (o[k] ||= { n: 0, ok: 0 }).n += 1; o[k].ok += ok; };
      for (const r of allLog().sort(byTime)) {
        const s = st.get(r.id);
        if (!s) continue;
        const before = applyReview(s, r);
        const ok = r.g >= 2 ? 1 : 0;
        add(byStage, before >= DONE ? '毕业' : `S${before}`, ok);
        add(byType, byId.get(r.id).type, ok);
      }
      const fmt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { 次数: v.n, 记住率: `${((v.ok / v.n) * 100).toFixed(1)}%` }]));
      console.log('按复习前阶段（目标 85%–90%；<80% 间隔×0.8，>95% 间隔×1.2）');
      console.table(fmt(byStage));
      console.log('按类型');
      console.table(fmt(byType));
      return { byStage, byType };
    },
    pending: () => toTSV(pending),
    copyPending,
    clearPending() { pending = []; savePending(); rebuild(); updateChrome(); return 'cleared'; },
    config(patch) {
      if (patch && typeof patch === 'object') {
        cfg = { ...cfg, ...patch };
        store.set(KEY.cfg, { ...store.get(KEY.cfg, {}), ...patch });
        cfg = loadCfg();
        rebuild();
      }
      return { ...cfg };
    },
    resetConfig() { store.set(KEY.cfg, {}); cfg = loadCfg(); rebuild(); return { ...cfg }; },
    reload: () => load(),
    get cards() { return cards; },
    get log() { return allLog().sort(byTime); },
  };
  window.LL = API;
  console.info('%cことばカード%c  输入 LL.help() 查看控制台命令', 'font-weight:700', 'color:gray');

  load();
})();
