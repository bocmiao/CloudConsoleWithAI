/* Visit logs analytics, Baize tracker analytics, and Tencent EdgeOne real-time stats, protection & cache purge. */
import { api, pageGet, notify, pref, setPref, fmtCount, fmtBytes, fmtBits, clockText, whenText } from './api-client.js';
const { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick, inject, provide } = Vue;

const VISIT_RANGES = [{ d: 1, text: '今天' }, { d: 7, text: '7 天' }, { d: 30, text: '30 天' }];
const VISIT_SECTIONS = [{ id: 'overview', text: '概览' }, { id: 'visitors', text: '访客' }, { id: 'content', text: '内容' }, { id: 'security', text: '安全' }];
const RISK = { high: { text: '高风险', cls: 'crit' }, medium: { text: '中风险', cls: 'warn' }, low: { text: '低风险', cls: 'low' }, none: { text: '正常', cls: 'ok' } };
const VERDICT = { block: '建议封禁', watch: '继续观察', ignore: '不用管' };
// Reports already seen this session, by source.
const visitMemo = new Map();

// Baize is a separate analytics source. Its tracker metrics must not be
// added to the request-log totals shown by VisitStats.
export const BaizeStats = {
  props: { active: Boolean },
  emits: ['ask'],
  setup(props, { emit }) {
    const saved = ref({ baseUrl: '', siteId: '', name: '', hasToken: false });
    const form = reactive({ baseUrl: '', siteId: '', name: '', token: '' });
    const editing = ref(false), busy = ref(false), loading = ref(false);
    const days = ref(7), report = ref(null), error = ref('');
    let loadAgain = false;
    const loadKey = () => [saved.value.baseUrl, saved.value.siteId, days.value].join('|');
    const count = n => n == null ? '—' : Number(n).toLocaleString('zh-CN');
    const percent = n => n == null ? '—' : (Number(n) * 100).toFixed(1) + '%';
    async function loadSettings() {
      try {
        saved.value = await api('GET', '/api/baize/settings');
        Object.assign(form, { baseUrl: saved.value.baseUrl || '', siteId: saved.value.siteId || '', name: saved.value.name || '', token: '' });
        editing.value = !saved.value.hasToken;
        if (saved.value.hasToken) await load();
      } catch (e) { error.value = e.message; }
    }
    async function load() {
      if (!saved.value.hasToken) return;
      if (loading.value) { loadAgain = true; return; }
      const key = loadKey();
      loading.value = true; error.value = '';
      try { const next = await api('GET', '/api/baize/stats?days=' + days.value); if (key === loadKey()) report.value = next; }
      catch (e) { if (key === loadKey()) error.value = e.message; }
      finally {
        loading.value = false;
        if (loadAgain || key !== loadKey()) { loadAgain = false; if (saved.value.hasToken) load(); }
      }
    }
    async function save() {
      busy.value = true; error.value = '';
      try {
        saved.value = await api('PUT', '/api/baize/settings', { ...form });
        form.token = ''; editing.value = false; report.value = null;
        await load();
      } catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    async function remove() {
      if (!confirm('从 Miao Panel 移除这个 Baize 站点连接？Baize 内的数据不会删除。')) return;
      busy.value = true; error.value = '';
      try { await api('DELETE', '/api/baize/settings'); report.value = null; await loadSettings(); }
      catch (e) { error.value = e.message; }
      finally { busy.value = false; }
    }
    function ask() {
      const r = report.value;
      if (!r) return;
      const pages = (r.pages || []).slice(0, 5).map(p => `${p.path} ${p.pv} PV`).join('；');
      const sources = (r.sources || []).slice(0, 5).map(s => `${s.channel} ${s.pv} PV`).join('；');
      emit('ask', `分析 Baize 站点「${r.name}」最近 ${days.value} 天的数据。PV ${r.pv ?? '不可用'}，UV ${r.uv ?? '不可用'}，会话 ${r.sessions ?? '不可用'}；统计覆盖率 ${percent(r.coverage)}，范围状态 ${r.rangeStatus}。热门页面：${pages || '无'}。来源：${sources || '无'}。请先说明覆盖率和不同统计口径的限制，再给建议。`);
    }
    watch(days, load);
    watch(() => props.active, on => { if (on && !saved.value.hasToken) loadSettings(); });
    onMounted(loadSettings);
    return { saved, form, editing, busy, loading, days, report, error, count, percent, load, save, remove, ask };
  },
  template: `
    <div class="vs">
      <div class="notice"><ui-icon name="info"></ui-icon>Baize 使用站点追踪事件，下面的 PV、UV 与服务器日志、EdgeOne 请求统计口径不同，不能相加。</div>
      <div class="notice" v-if="error"><ui-icon name="alert"></ui-icon>{{ error }}</div>
      <section class="card" v-if="editing">
        <header class="card-head"><h3>连接 Baize 站点</h3></header>
        <div class="row form"><label class="k" for="baize-url">Baize 地址</label><span class="v"><input id="baize-url" v-model.trim="form.baseUrl" placeholder="https://analytics.example.com" autocomplete="url"></span></div>
        <div class="row form"><label class="k" for="baize-id">站点 ID</label><span class="v"><input id="baize-id" v-model.trim="form.siteId" placeholder="Baize 站点 ID" autocomplete="off"></span></div>
        <div class="row form"><label class="k" for="baize-name">显示名称</label><span class="v"><input id="baize-name" v-model.trim="form.name" placeholder="我的网站"></span></div>
        <div class="row form"><label class="k" for="baize-token">只读 API Token</label><span class="v"><input id="baize-token" v-model="form.token" type="password" :placeholder="saved.hasToken ? '留空则保持原 Token' : '在 Baize 站点内创建 read Token'" autocomplete="off"></span></div>
        <div class="row"><button class="primary" @click="save" :disabled="busy">保存并读取统计</button><button class="plain" v-if="saved.hasToken" @click="editing = false">取消</button></div>
        <p class="small secondary">Token 只保存在 Miao Panel 的密钥存储中；创建时选择 read 权限，不要填写采集 write-key。更换地址或站点时需要重新填写 Token。</p>
      </section>
      <template v-if="saved.hasToken && !editing">
        <div class="stat-bar"><b>{{ saved.name }}</b><span class="segmented" role="tablist" aria-label="Baize 时间范围"><button v-for="d in [1, 7, 30]" :key="d" role="tab" :aria-selected="days === d" :class="{on: days === d}" @click="days = d">{{ d === 1 ? '24 小时' : d + ' 天' }}</button></span><span class="grow"></span><button class="plain" @click="load" :disabled="loading">刷新</button><button class="plain" @click="editing = true">连接设置</button><button class="plain" @click="remove" :disabled="busy">移除</button></div>
        <p class="small secondary"><a :href="saved.baseUrl" target="_blank" rel="noopener noreferrer">打开 Baize 完整分析 ↗</a></p>
        <div class="notice" v-if="loading && !report"><span class="spinner"></span>正在读取 Baize 统计……</div>
        <template v-if="report">
          <div class="notice" v-if="report.coverage !== 1 || report.rangeStatus !== 'complete'">当前统计覆盖率 {{ percent(report.coverage) }}，范围状态 {{ report.rangeStatus }}。未聚合或不可用的区间不能当成零访问。</div>
          <div class="tiles four"><div class="tile"><div class="label">PV · 页面浏览</div><div class="value">{{ count(report.pv) }}</div></div><div class="tile"><div class="label">UV · 访客</div><div class="value">{{ count(report.uv) }}</div><div class="sub" v-if="report.uv === null">此站点的隐私模式可能不支持跨日 UV</div></div><div class="tile"><div class="label">会话</div><div class="value">{{ count(report.sessions) }}</div></div><div class="tile"><div class="label">跳出率</div><div class="value">{{ percent(report.bounceRate) }}</div></div></div>
          <p class="small secondary">统计区间 {{ report.from }} 至 {{ report.to }}（UTC） · 平均会话时长 {{ report.averageDuration == null ? '—' : Math.round(report.averageDuration) + ' 秒' }} · 聚合水位 {{ report.watermark || '未知' }}</p>
          <div class="row"><button class="primary" @click="ask">让 AI 分析这份摘要</button></div>
          <div class="tiles two"><section class="card"><header class="card-head"><h3>热门页面</h3></header><div class="row" v-for="p in report.pages" :key="p.path"><span class="grow mono">{{ p.path }}</span><b>{{ count(p.pv) }} PV</b></div><div class="row secondary" v-if="!report.pages.length">暂无可用数据</div></section><section class="card"><header class="card-head"><h3>访问来源</h3></header><div class="row" v-for="s in report.sources" :key="s.channel"><span class="grow">{{ s.channel }}</span><b>{{ count(s.pv) }} PV</b></div><div class="row secondary" v-if="!report.sources.length">暂无可用数据</div></section></div>
        </template>
      </template>
    </div>`
};

// 访问分析: visits counted from access logs (EdgeOne's or a server's),
// in four sections, with the IPs worth a look and blocking.
export const VisitStats = {
  props: { servers: { type: Array, default: () => [] }, active: Boolean, tencent: Boolean, request: Object },
  emits: ['ask', 'section'],
  setup(props, { emit }) {
    const sources = ref([]);
    const source = ref(pref('miao.visitSource', ''));
    const days = ref(Number(pref('miao.visitDays', '7')) || 7);
    const site = ref('*');
    const section = ref(pref('miao.visitSection', 'overview'));
    const series = ref('pv');
    const data = ref(null);
    const loading = ref(false);
    const error = ref('');
    const judging = ref(false);
    const judgements = reactive({}); // source|days -> {summary, verdicts, cost, currency}
    const picked = ref(new Set());
    const manualIPs = ref('');
    const manualZone = ref('');
    const showAll = ref(false);
    const drawer = ref(null); // IP profile shown on the side
    const plan = ref(null); // checklist being confirmed
    const planning = ref(false);
    const blocked = ref([]);
    let seq = 0;
    // Today is counted per hour for PV and requests only.
    watch(days, v => { setPref('miao.visitDays', String(v)); if (v === 1 && !['pv', 'requests'].includes(series.value)) series.value = 'pv'; }, { immediate: true });
    watch(section, v => { setPref('miao.visitSection', v); emit('section', v); });
    watch(() => props.request, r => { if (r && r.section) section.value = r.section; });

    async function loadSources() {
      try {
        sources.value = await api('GET', '/api/visits/sources');
        if (!sources.value.some(s => s.key === source.value)) source.value = sources.value.length ? sources.value[0].key : '';
      } catch (e) { error.value = e.message; }
    }
    // The server answers at once with the last report it has (even from
    // before a restart); if old it is shown while counting again.
    async function load(refresh) {
      if (!source.value) return;
      const memo = visitMemo.get(source.value);
      if (memo) data.value = memo;
      else if (!data.value || data.value.sourceKey !== source.value) data.value = null;
      const n = ++seq;
      loading.value = true; error.value = '';
      const base = `/api/visits?source=${encodeURIComponent(source.value)}`;
      try {
        let d = await api('GET', base + (refresh ? '&refresh=1' : ''));
        if (n !== seq) return;
        data.value = d; visitMemo.set(source.value, d);
        if (d.refreshing) {
          d = await api('GET', base + '&wait=1');
          if (n !== seq) return;
          data.value = d; visitMemo.set(source.value, d);
        }
      } catch (e) { if (n === seq) error.value = e.message; }
      finally { if (n === seq) loading.value = false; }
    }
    async function loadBlocked(force) {
      if (!props.tencent) { blocked.value = []; return; }
      try { blocked.value = await pageGet('/api/visits/blocked', { force: force === true, fresh: d => { blocked.value = d; } }); } catch { blocked.value = []; }
      loadAuto();
    }
    // 自动封禁: the rule the user turns on, and what it did.
    const auto = ref(null);
    const autoEdit = ref(false);
    const autoBusy = ref(false);
    const autoForm = reactive({ enabled: true, level: 'high', requireAI: true, hours: 24, allowText: '' });
    async function loadAuto() {
      if (!props.tencent) { auto.value = null; return; }
      try { auto.value = await api('GET', '/api/autoblock'); } catch { auto.value = null; }
    }
    function editAuto() {
      const st = (auto.value && auto.value.settings) || {};
      Object.assign(autoForm, { enabled: true, level: st.level || 'high', requireAI: st.requireAI !== false, hours: st.hours ?? 24, allowText: (st.allow || []).join('\n') });
      autoEdit.value = true;
    }
    async function saveAuto(enabled) {
      autoBusy.value = true;
      try {
        auto.value = await api('PUT', '/api/autoblock', { enabled: enabled ?? autoForm.enabled, level: autoForm.level, requireAI: autoForm.requireAI,
          hours: Number(autoForm.hours), allow: autoForm.allowText.split(/[\s,，]+/).filter(Boolean) });
        autoEdit.value = false;
        notify(auto.value.settings.enabled ? '自动封禁已开启' : '自动封禁已关闭', 'ok');
      } catch (e) { notify(e.message, 'error'); }
      finally { autoBusy.value = false; }
    }
    async function turnOffAuto() {
      const st = auto.value.settings;
      Object.assign(autoForm, { level: st.level, requireAI: st.requireAI, hours: st.hours, allowText: (st.allow || []).join('\n') });
      await saveAuto(false);
    }
    async function runAuto() {
      autoBusy.value = true;
      try { auto.value = await api('POST', '/api/autoblock/run'); notify(auto.value.lastNote || '检查完了', 'ok'); loadBlocked(); }
      catch (e) { notify(e.message, 'error'); }
      finally { autoBusy.value = false; }
    }
    const autoRule = computed(() => {
      const st = auto.value && auto.value.settings;
      if (!st) return '';
      const who = (st.level === 'medium' ? '高风险和中风险 IP' : '高风险 IP') + (st.requireAI ? '（AI 也建议封禁的）' : '');
      const how = !st.hours ? '一直封禁，直到手动解封' : st.hours % 24 === 0 ? `封禁 ${st.hours / 24} 天` : `封禁 ${st.hours} 小时`;
      return who + '，' + how + ((st.allow || []).length ? `，不封 ${st.allow.length} 个你列出的 IP/网段` : '');
    });
    const autoUntil = computed(() => new Map(((auto.value && auto.value.blocked) || []).map(b => [b.ip, b.until])));
    const untilText = u => { if (!u) return '一直封禁'; const d = new Date(u); return isNaN(d) ? u : `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 解封`; };
    watch(source, v => { setPref('miao.visitSource', v); site.value = '*'; picked.value = new Set(); load(false); });
    // Picks belong to the list they were made in.
    watch([site, days], () => { picked.value = new Set(); });
    watch(() => props.active, on => { if (on) { loadSources().then(() => load(false)); loadBlocked(); } });
    watch(() => props.servers.length, () => loadSources());
    watch(() => props.tencent, () => { loadSources(); loadBlocked(); });
    onMounted(async () => { await loadSources(); load(false); loadBlocked(); });

    const siteNames = computed(() => ((data.value && data.value.sites) || []).map(s => s.name).filter(n => n !== '*'));
    watch(siteNames, names => { if (names.length && site.value !== '*' && !names.includes(site.value)) site.value = '*'; });
    watch(siteNames, names => { if (!names.includes(manualZone.value)) manualZone.value = ''; });
    const range = computed(() => data.value && data.value.ranges ? data.value.ranges[String(days.value)] : null);
    const cur = computed(() => range.value && range.value.sites ? (range.value.sites[site.value] || range.value.sites['*'] || null) : null);
    const total = computed(() => cur.value ? cur.value.total : {});
    const top = kind => (cur.value && cur.value.top && cur.value.top[kind]) || [];
    const siteRows = computed(() => range.value ? siteNames.value.map(n => ({ name: n, total: (range.value.sites[n] || {}).total || {} })) : []);

    // IPs: those that touched the chosen site, riskiest first.
    const ips = computed(() => {
      const list = (range.value && range.value.ips) || [];
      return site.value === '*' ? list : list.filter(p => (p.sites || []).some(s => s.value === site.value));
    });
    const risky = computed(() => ips.value.filter(p => p.risk !== 'none'));
    const ipRows = computed(() => showAll.value ? ips.value : risky.value);
    const counts = computed(() => ({
      high: risky.value.filter(p => p.risk === 'high').length,
      medium: risky.value.filter(p => p.risk === 'medium').length,
      low: risky.value.filter(p => p.risk === 'low').length,
      // high-risk IPs not blocked yet: what still needs doing
      open: risky.value.filter(p => p.risk === 'high' && !blockedSet.value.has(p.ip)).length,
    }));
    const judgement = computed(() => judgements[source.value + '|' + days.value] || null);
    const verdictOf = ip => { const j = judgement.value; return j ? (j.verdicts || []).find(v => v.ip === ip) : null; };
    const blockable = p => !p.edgeOne && !p.crawler && !/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(p.ip);
    // Server logs say which requests came to the server itself rather than
    // through EdgeOne; blocking in EdgeOne does not stop those.
    const fromServer = computed(() => String(source.value).startsWith('server:'));
    const directRows = computed(() => fromServer.value ? ipRows.value.filter(p => p.direct > 0).length : 0);
    const blockedSet = computed(() => new Set(blocked.value.flatMap(z => z.ips)));
    function togglePick(ip) {
      const next = new Set(picked.value);
      next.has(ip) ? next.delete(ip) : next.add(ip);
      picked.value = next;
    }
    function pickSuggested() {
      picked.value = new Set(ips.value.filter(p => blockable(p) && !blockedSet.value.has(p.ip) &&
        (verdictOf(p.ip) ? verdictOf(p.ip).action === 'block' : p.risk === 'high')).map(p => p.ip));
    }
    async function judge() {
      judging.value = true;
      try {
        const want = picked.value.size ? [...picked.value] : [];
        judgements[source.value + '|' + days.value] = await api('POST', '/api/visits/judge', { source: source.value, days: days.value, ips: want });
        loadSpendSoon();
      } catch (e) { notify(e.message, 'error'); }
      finally { judging.value = false; }
    }
    const loadSpendSoon = inject('loadSpend', () => {});
    async function block(list, zone = '') {
      planning.value = true;
      try { plan.value = await api('POST', '/api/visits/block', { source: source.value, ips: list, zone }); }
      catch (e) { notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    function blockManual() {
      const list = [...new Set(manualIPs.value.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean))];
      if (!list.length) return;
      block(list, manualZone.value);
    }
    async function unblock(zone, ip) {
      planning.value = true;
      try { plan.value = await api('POST', '/api/visits/unblock', { zone, ips: [ip] }); }
      catch (e) { notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    function planDone(p) {
      loadBlocked(); picked.value = new Set();
      // Once the server records real IPs, the warning about EdgeOne's nodes changes.
      if (p && (p.stepList || []).some(s => s.capability === 'nginx.realip')) load(true);
    }
    // realIP proposes the checklist that makes the server log real visitor IPs.
    async function realIP() {
      const id = (data.value || {}).serverId;
      if (!id) return;
      planning.value = true;
      try { plan.value = await api('POST', `/api/servers/${id}/realip`); }
      catch (e) { notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    const planServerName = computed(() => {
      const id = plan.value && plan.value.serverId;
      return id ? (props.servers.find(s => s.id === id) || { name: `服务器 ${id}` }).name : '腾讯云';
    });
    function openIP(ip) {
      const p = ((range.value && range.value.ips) || []).find(x => x.ip === ip);
      if (p) drawer.value = p;
      else notify('这个 IP 访问得不多，没有详细记录', 'ok');
    }

    // What needs attention, most important first.
    const alerts = computed(() => {
      const out = [];
      const d = data.value;
      if (!d) return out;
      if (d.problem) out.push({ level: 'info', text: d.problem });
      for (const s of d.sites || []) {
        if (s.warning && (site.value === '*' || s.name === site.value)) out.push({ level: 'warn', text: (site.value === '*' ? s.name + '：' : '') + s.warning, fix: s.fix });
      }
      for (const l of top('leak')) out.push({ level: 'crit', text: `敏感文件被成功下载：${l.value.replace(/^200 /, '')}（${l.count} 次）。里面的密钥或代码可能已经泄露，请删除或禁止访问这个文件，并更换其中的密码和密钥。`, ask: `我的网站 ${l.value.replace(/^200 /, '')} 返回了 200，可能泄露了敏感信息，帮我看看怎么处理` });
      const c = counts.value;
      if (c.open) out.push({ level: 'crit', text: `发现 ${c.open} 个高风险 IP 还没有封禁（扫描、攻击或猜密码）`, go: 'security' });
      else if (c.high) out.push({ level: 'info', text: `${c.high} 个高风险 IP 都已在 EdgeOne 封禁`, go: 'security' });
      if (c.medium) out.push({ level: 'warn', text: `有 ${c.medium} 个可疑 IP 值得看一看`, go: 'security' });
      const t = total.value;
      if (t.requests > 50 && t.e5xx / t.requests > 0.01) out.push({ level: 'warn', text: `服务器出错（5xx）${fmtCount(t.e5xx)} 次，占请求的 ${(t.e5xx / t.requests * 100).toFixed(1)}%`, go: 'content' });
      if (t.requests > 50 && t.bots / t.requests > 0.5) out.push({ level: 'info', text: `爬虫和程序占了请求的 ${Math.round(t.bots / t.requests * 100)}%` , go: 'visitors' });
      const dead = top('dead');
      if (dead.length) out.push({ level: 'info', text: `发现 ${dead.length >= 20 ? '20 多' : dead.length} 个死链：有人点链接打开却是 404`, go: 'content' });
      for (const n of d.notes || []) out.push({ level: 'info', text: n });
      return out;
    });

    // Trend: per hour today, per day otherwise.
    const dayTime = s => { const [y, m, dd] = s.split('-').map(Number); return new Date(y, m - 1, dd).getTime() / 1000; };
    const SERIES = { pv: 'PV', uv: 'UV', ip: 'IP', requests: '请求' };
    const trend = computed(() => {
      const d = data.value;
      if (!d) return { main: [], more: [] };
      if (days.value === 1) {
        const hours = (d.hours && d.hours[site.value]) || [];
        const base = d.today ? dayTime(d.today) : 0;
        const last = hours.reduce((m, h) => h.requests > 0 ? h.hour : m, 0);
        const list = hours.filter(h => h.hour <= Math.max(last, 1));
        const key = series.value === 'requests' ? 'requests' : 'pv';
        const pts = k => list.map(h => ({ t: base + h.hour * 3600, v: h[k] }));
        return { main: pts(key), more: [{ label: key === 'pv' ? '次请求' : 'PV', points: pts(key === 'pv' ? 'requests' : 'pv') }] };
      }
      const list = ((d.days && d.days[site.value]) || []).slice(-days.value);
      const pts = k => list.map(x => ({ t: dayTime(x.date), v: x[k] }));
      return { main: pts(series.value), more: Object.keys(SERIES).filter(k => k !== series.value).map(k => ({ label: SERIES[k], points: pts(k) })) };
    });
    const dayRows = computed(() => (((data.value && data.value.days) || {})[site.value] || []).slice(-days.value).reverse());
    const hourRows = computed(() => (((data.value && data.value.hours) || {})[site.value] || []).filter(h => h.requests > 0).reverse());
    // Full days only (today is not over): the last N days against the N
    // before them. Only PV and requests add up over days.
    const fullDays = computed(() => {
      const list = (data.value && data.value.days && data.value.days[site.value]) || [];
      return list.length && list[list.length - 1].date === data.value.today ? list.slice(0, -1) : list;
    });
    function delta(key) {
      const n = days.value, list = fullDays.value;
      if (n === 1 || list.length < n * 2) return null;
      const sum = arr => arr.reduce((s, x) => s + x[key], 0);
      const now = sum(list.slice(-n)), before = sum(list.slice(-2 * n, -n));
      return before ? Math.round((now - before) / before * 100) : null;
    }
    const yesterday = key => { const l = fullDays.value; return l.length ? l[l.length - 1][key] : null; };
    const pct = (a, b) => b > 0 ? (a / b * 100).toFixed(1) + '%' : '—';
    const rangeText = computed(() => (VISIT_RANGES.find(r => r.d === days.value) || {}).text);
    function askAI() {
      const who = site.value === '*' ? '所有网站' : site.value;
      const src = source.value === 'edgeone' ? 'EdgeOne 日志（source=edgeone）' : `服务器日志（server_id=${(data.value || {}).serverId}）`;
      emit('ask', `根据${src}分析 ${who} ${days.value === 1 ? '今天' : '最近' + rangeText.value}的访问情况：PV、UV、IP 和地区有没有异常变化，访客主要看了什么、从哪里来，爬虫、错误和可疑 IP 多不多，有没有需要处理的问题？`);
    }
    function askIP(p) {
      emit('ask', `分析一下 IP ${p.ip}（${p.place || ''} ${p.isp || ''}）最近${rangeText.value}在我网站上的行为：它访问了什么、频率如何、是不是扫描或攻击，要不要封禁？`);
    }
    // "blog.x.com/old ← /about": the missing address, and the page (or the
    // other website) whose link led there.
    const deadLinks = computed(() => top('dead').map(it => {
      const [to, from] = it.value.split(' ← ');
      return { value: to, count: it.count, note: from ? (from.startsWith('/') ? '站内 ' + from : '来自 ' + from) : '' };
    }));
    function askDead() {
      const list = top('dead').slice(0, 15).map(it => `${it.value}（${it.count} 次）`).join('\n');
      emit('ask', `我的网站有这些死链（有人点链接打开却是 404，← 后面是链接所在的页面或网站）：\n${list}\n帮我看看这些地址原来是什么、应该怎么修（改链接、做 301 跳转还是恢复页面）。`);
    }
    return { sources, source, days, site, section, series, data, loading, error, load, loadBlocked, siteNames, range, cur, total, top, siteRows,
      ips, risky, ipRows, counts, judgement, verdictOf, blockable, blockedSet, picked, togglePick, pickSuggested, judge, judging, showAll, manualIPs, manualZone, blockManual,
      block, unblock, plan, planning, planDone, realIP, planServerName, fromServer, directRows, blocked, drawer, openIP, alerts, trend, dayRows, hourRows, delta, yesterday, pct, SERIES,
      askAI, askIP, deadLinks, askDead, auto, autoEdit, autoBusy, autoForm, editAuto, saveAuto, turnOffAuto, runAuto, autoRule, autoUntil, untilText, VISIT_RANGES, VISIT_SECTIONS, RISK, VERDICT, fmtCount, fmtBytes, whenText };
  },
  template: `
  <div class="vs">
    <div class="group" v-if="!sources.length && !error"><div class="row secondary">添加服务器或者填写腾讯云密钥后，这里会统计网站的访问日志。</div></div>
    <template v-else>
      <div class="stat-bar">
        <label class="field"><span>数据</span>
          <select v-model="source" aria-label="数据来源"><option v-for="s in sources" :key="s.key" :value="s.key">{{ s.title }}</option></select></label>
        <label class="field"><span>网站</span>
          <select v-model="site" aria-label="网站"><option value="*">全部网站</option><option v-for="n in siteNames" :key="n" :value="n">{{ n }}</option></select></label>
        <span class="segmented" role="tablist" aria-label="时间">
          <button v-for="r in VISIT_RANGES" :key="r.d" role="tab" :aria-selected="days === r.d" :class="{ on: days === r.d }" @click="days = r.d">{{ r.text }}</button>
        </span>
        <span class="grow"></span>
        <span class="small tertiary live-note" v-if="data && data.checkedAt">
          <span class="spinner inline" v-if="loading"></span>{{ loading ? '正在更新，下面是 ' : '统计于 ' }}{{ whenText(data.checkedAt) }}{{ loading ? ' 的结果' : '' }}
        </span>
        <button class="plain" @click="load(true); loadBlocked(true)" :disabled="loading" title="重新统计"><ui-icon name="refresh"></ui-icon>刷新</button>
        <button class="primary" @click="askAI" :disabled="!cur"><ui-icon name="sparkles"></ui-icon>让 AI 分析</button>
      </div>
      <p class="source-note small tertiary" v-if="sources.length">{{ (sources.find(s => s.key === source) || {}).note }}</p>

      <nav class="subtabs" role="tablist">
        <button v-for="s in VISIT_SECTIONS" :key="s.id" role="tab" :aria-selected="section === s.id" :class="{ on: section === s.id }" @click="section = s.id">
          {{ s.text }}<span class="badge crit" v-if="s.id === 'security' && counts.open" :title="counts.open + ' 个高风险 IP 还没有封禁'">{{ counts.open }}</span>
        </button>
      </nav>

      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="notice" v-if="!data && loading"><span class="spinner"></span>正在统计访问日志（第一次要下载或读取日志，可能要一两分钟）……</div>

      <template v-if="cur">
        <!-- 概览 -->
        <template v-if="section === 'overview'">
          <div class="alerts" v-if="alerts.length">
            <div class="alert" v-for="(a, i) in alerts" :key="i" :class="'al-' + a.level">
              <ui-icon :name="a.level === 'crit' ? 'alert' : a.level === 'warn' ? 'warn' : 'info'"></ui-icon>
              <span class="grow">{{ a.text }}</span>
              <button class="link small" v-if="a.go" @click="section = a.go">查看</button>
              <button class="link small" v-if="a.ask" @click="$emit('ask', a.ask)">让 AI 处理</button>
              <button class="link small" v-if="a.fix === 'realip'" @click="realIP" :disabled="planning">让服务器记录真实 IP</button>
            </div>
          </div>
          <div class="kpi-group">
            <div class="kpi-title">访问</div>
            <div class="tiles four">
              <div class="tile"><div class="label">PV · 浏览量</div><div class="value">{{ fmtCount(total.pv) }}</div>
                <div class="sub" v-if="days === 1 && yesterday('pv') !== null">昨天全天 {{ fmtCount(yesterday('pv')) }}</div>
                <div class="sub" v-else-if="delta('pv') !== null" :title="'最近 ' + days + ' 个整天（不含今天）和再往前 ' + days + ' 天相比'">
                  <span :class="delta('pv') >= 0 ? 'up' : 'down'">{{ delta('pv') >= 0 ? '↑' : '↓' }} {{ Math.abs(delta('pv')) }}%</span> 较前 {{ days }} 天</div>
                <div class="sub" v-else>打开网页的次数</div></div>
              <div class="tile"><div class="label">UV · 访客</div><div class="value">{{ fmtCount(total.uv) }}</div><div class="sub">不同的 IP + 浏览器</div></div>
              <div class="tile"><div class="label">IP · 独立 IP</div><div class="value">{{ fmtCount(total.ip) }}</div><div class="sub">浏览过网页的 IP</div></div>
              <div class="tile"><div class="label">人均浏览</div><div class="value">{{ total.uv ? (total.pv / total.uv).toFixed(1) : '—' }}</div><div class="sub">每个访客看的页面数</div></div>
            </div>
          </div>
          <div class="kpi-group">
            <div class="kpi-title">请求与质量</div>
            <div class="tiles four">
              <div class="tile"><div class="label">请求数</div><div class="value">{{ fmtCount(total.requests) }}</div>
                <div class="sub" v-if="days === 1 && yesterday('requests') !== null">昨天全天 {{ fmtCount(yesterday('requests')) }}</div>
                <div class="sub" v-else-if="delta('requests') !== null" :title="'最近 ' + days + ' 个整天（不含今天）和再往前 ' + days + ' 天相比'">
                  <span :class="delta('requests') >= 0 ? 'up' : 'down'">{{ delta('requests') >= 0 ? '↑' : '↓' }} {{ Math.abs(delta('requests')) }}%</span> 较前 {{ days }} 天</div>
                <div class="sub" v-else>含图片、脚本、接口</div></div>
              <div class="tile"><div class="label">爬虫和程序</div><div class="value">{{ pct(total.bots, total.requests) }}</div><div class="sub">{{ fmtCount(total.bots) }} 次请求</div></div>
              <div class="tile"><div class="label">流量</div><div class="value">{{ fmtBytes(total.bytes) }}</div><div class="sub">{{ source === 'edgeone' ? 'EdgeOne 发给访客' : '服务器发出' }}</div></div>
              <div class="tile"><div class="label">错误率</div><div class="value">{{ pct(total.e4xx + total.e5xx, total.requests) }}</div><div class="sub">4xx {{ fmtCount(total.e4xx) }} · 5xx {{ fmtCount(total.e5xx) }}</div></div>
            </div>
          </div>

          <section class="card">
            <header class="card-head">
              <h3>{{ days === 1 ? '今天每小时' : '每天' }}</h3>
              <span class="segmented small">
                <button v-for="(t, k) in SERIES" :key="k" v-show="days > 1 || k === 'pv' || k === 'requests'" :class="{ on: series === k }" @click="series = k">{{ t }}</button>
              </span>
            </header>
            <line-chart :points="trend.main" :more="trend.more" :label="SERIES[series] || 'PV'" :span="days === 1 ? 24 : days * 24" partial></line-chart>
            <details class="card-foot">
              <summary><ui-icon name="chevron"></ui-icon>{{ days === 1 ? '每小时明细' : '每天明细' }}</summary>
              <div class="table-wrap">
                <table class="table visit-table" v-if="days > 1">
                  <thead><tr><th>日期</th><th class="num">PV</th><th class="num">UV</th><th class="num">IP</th><th class="num">请求</th><th class="num">爬虫</th><th class="num">流量</th><th class="num">4xx / 5xx</th></tr></thead>
                  <tbody><tr v-for="d in dayRows" :key="d.date"><td>{{ d.date.slice(5).replace('-', '月') }}日</td><td class="num">{{ fmtCount(d.pv) }}</td><td class="num">{{ fmtCount(d.uv) }}</td><td class="num">{{ fmtCount(d.ip) }}</td>
                    <td class="num">{{ fmtCount(d.requests) }}</td><td class="num">{{ fmtCount(d.bots) }}</td><td class="num">{{ fmtBytes(d.bytes) }}</td><td class="num">{{ d.e4xx }} / {{ d.e5xx }}</td></tr></tbody>
                </table>
                <table class="table visit-table" v-else>
                  <thead><tr><th>时间</th><th class="num">PV</th><th class="num">请求</th></tr></thead>
                  <tbody><tr v-for="h in hourRows" :key="h.hour"><td>{{ h.hour }}:00</td><td class="num">{{ fmtCount(h.pv) }}</td><td class="num">{{ fmtCount(h.requests) }}</td></tr></tbody>
                </table>
              </div>
            </details>
          </section>

          <div class="card-grid three">
            <section class="card"><header class="card-head"><h3>热门页面</h3><button class="link small" @click="section = 'content'">全部</button></header>
              <rank-list :items="top('page')" :total="total.pv" :limit="5" :expandable="false"></rank-list></section>
            <section class="card"><header class="card-head"><h3>来源</h3><button class="link small" @click="section = 'visitors'">全部</button></header>
              <rank-list :items="top('referer')" :total="total.pv" :limit="5" :expandable="false"></rank-list></section>
            <section class="card"><header class="card-head"><h3>访客地区</h3><button class="link small" @click="section = 'visitors'">全部</button></header>
              <rank-list :items="top('region')" :limit="5" :expandable="false"></rank-list></section>
          </div>

          <section class="card" v-if="site === '*' && siteRows.length > 1">
            <header class="card-head"><h3>各网站</h3><span class="small tertiary">点一行只看这个网站</span></header>
            <div class="table-wrap">
              <table class="table visit-table site-table">
                <thead><tr><th>网站</th><th class="num">PV</th><th class="num">UV</th><th class="num">IP</th><th class="num">请求</th><th class="num">流量</th><th></th></tr></thead>
                <tbody><tr v-for="s in siteRows" :key="s.name" class="clickable" @click="site = s.name">
                  <td>{{ s.name }}</td><td class="num">{{ fmtCount(s.total.pv) }}</td><td class="num">{{ fmtCount(s.total.uv) }}</td><td class="num">{{ fmtCount(s.total.ip) }}</td>
                  <td class="num">{{ fmtCount(s.total.requests) }}</td><td class="num">{{ fmtBytes(s.total.bytes) }}</td><td><ui-icon name="chevron" class="tertiary"></ui-icon></td></tr></tbody>
              </table>
            </div>
          </section>
        </template>

        <!-- 访客 -->
        <div class="card-grid" v-if="section === 'visitors'">
          <section class="card"><header class="card-head"><h3>访客地区</h3><span class="small tertiary">按独立 IP</span></header>
            <rank-list :items="top('region')"></rank-list></section>
          <section class="card"><header class="card-head"><h3>来源</h3><span class="small tertiary">打开网页前在哪里</span></header>
            <rank-list :items="top('referer')" :total="total.pv"></rank-list></section>
          <section class="card"><header class="card-head"><h3>访客 IP</h3><span class="small tertiary">点一行看它做了什么</span></header>
            <rank-list :items="top('ip')" :total="total.requests - total.bots" clickable @pick="openIP"></rank-list></section>
          <section class="card"><header class="card-head"><h3>运营商</h3><span class="small tertiary">按独立 IP</span></header>
            <rank-list :items="top('isp')"></rank-list></section>
          <section class="card"><header class="card-head"><h3>设备</h3></header>
            <rank-list :items="top('device')" :total="total.pv"></rank-list></section>
          <section class="card"><header class="card-head"><h3>爬虫和程序</h3><span class="small tertiary">{{ fmtCount(total.bots) }} 次请求</span></header>
            <rank-list :items="top('bot')" :total="total.bots"></rank-list></section>
        </div>

        <!-- 内容 -->
        <div class="card-grid" v-if="section === 'content'">
          <section class="card"><header class="card-head"><h3>受访页面</h3><span class="small tertiary">按 PV</span></header>
            <rank-list :items="top('page')" :total="total.pv"></rank-list></section>
          <section class="card"><header class="card-head"><h3>访问目录</h3><span class="small tertiary">按请求，含爬虫</span></header>
            <rank-list :items="top('dir')" :total="total.requests"></rank-list></section>
          <section class="card"><header class="card-head"><h3>出错的地址</h3><span class="small tertiary">404 多半是扫描或死链</span></header>
            <rank-list :items="top('errpage')" :total="total.e4xx + total.e5xx" empty="没有出错的请求"></rank-list></section>
          <section class="card"><header class="card-head"><h3>死链</h3>
              <span class="small tertiary">有人点链接打开却是 404，旁边是链接在哪</span>
              <button class="link small" v-if="deadLinks.length" @click="askDead">让 AI 看看</button></header>
            <rank-list :items="deadLinks" empty="没有发现死链"></rank-list></section>
          <section class="card"><header class="card-head"><h3>状态码</h3></header>
            <rank-list :items="top('status')" :total="total.requests"></rank-list></section>
        </div>

        <!-- 安全 -->
        <template v-if="section === 'security'">
          <div class="risk-summary">
            <span class="risk-chip crit">高风险 {{ counts.high }}</span>
            <span class="risk-chip warn">中风险 {{ counts.medium }}</span>
            <span class="risk-chip low">低风险 {{ counts.low }}</span>
            <span class="grow"></span>
            <label class="check small"><input type="checkbox" v-model="showAll"> 显示全部记录的 IP（{{ ips.length }}）</label>
          </div>
          <div class="alerts" v-if="source !== 'edgeone' && alerts.some(a => a.level === 'warn' && !a.go)">
            <div class="alert al-warn" v-for="(a, i) in alerts.filter(a => a.level === 'warn' && !a.go)" :key="i"><ui-icon name="warn"></ui-icon><span class="grow">{{ a.text }}</span>
              <button class="link small" v-if="a.fix === 'realip'" @click="realIP" :disabled="planning">让服务器记录真实 IP</button></div>
          </div>
          <div class="alert al-info judge-box" v-if="judgement">
            <ui-icon name="sparkles"></ui-icon>
            <span class="grow"><b>AI 研判：</b>{{ judgement.summary }}<span class="tertiary small" v-if="judgement.cost"> · 约 {{ judgement.currency === 'USD' ? '$' : '¥' }}{{ judgement.cost.toFixed(4) }}</span></span>
          </div>
          <section class="card">
            <header class="card-head">
              <h3>值得注意的 IP</h3>
              <span class="grow"></span>
              <button class="plain small" @click="pickSuggested" :disabled="!ips.length">选中建议封禁的</button>
              <button class="small" @click="judge" :disabled="judging || !ips.length"><span class="spinner inline" v-if="judging"></span><ui-icon name="sparkles" v-else></ui-icon>{{ picked.size ? 'AI 研判选中的 ' + picked.size + ' 个' : 'AI 研判' }}</button>
              <button class="primary small" @click="block([...picked])" :disabled="!picked.size || planning || !tencent" :title="tencent ? '' : '封禁通过 EdgeOne 进行，需要先填写腾讯云密钥'">封禁选中的 {{ picked.size }} 个</button>
            </header>
            <div class="row form" v-if="tencent"><label class="k" for="manual-block-ips">手动封禁</label><span class="v"><select v-model="manualZone" aria-label="封禁的网站"><option value="">选择网站</option><option v-for="name in siteNames" :key="name" :value="name">{{ name }}</option></select><input id="manual-block-ips" v-model="manualIPs" placeholder="多个 IP 用逗号或空格隔开" autocomplete="off" spellcheck="false"><span class="small secondary block">只在所选网站的 EdgeOne 站点封禁；会核对节点和搜索引擎，再显示确认清单。</span></span><button @click="blockManual" :disabled="planning || !manualZone || !manualIPs.trim()">生成封禁清单</button></div>
            <p class="small secondary card-note" v-if="directRows">{{ directRows }} 个 IP 标了「直连服务器」：它们直接访问服务器的 IP，没经过 EdgeOne。在 EdgeOne 封禁只能挡住它们经过 EdgeOne 的访问，挡不住直接访问服务器。</p>
            <div class="table-wrap">
              <table class="table ip-table" v-if="ipRows.length">
                <thead><tr><th></th><th>IP</th><th>风险</th><th>它做了什么</th><th class="num">请求</th><th class="num">404/403</th><th class="num">每分钟最多</th><th>最后访问</th></tr></thead>
                <tbody>
                  <tr v-for="p in ipRows" :key="p.ip" class="clickable" @click="drawer = p">
                    <td @click.stop><input type="checkbox" :checked="picked.has(p.ip)" :disabled="!blockable(p) || blockedSet.has(p.ip)" @change="togglePick(p.ip)" :aria-label="'选中 ' + p.ip"></td>
                    <td><div class="mono-ish">{{ p.ip }}</div><div class="small tertiary">{{ p.place || '未知' }} {{ p.isp }}</div>
                      <span class="tag direct-tag" v-if="fromServer && p.direct > 0" :title="'有 ' + p.direct + ' 次请求直接访问服务器 IP，没经过 EdgeOne'">直连服务器</span></td>
                    <td><span class="risk-chip" :class="RISK[p.risk].cls">{{ RISK[p.risk].text }}</span>
                      <div class="small verdict" v-if="verdictOf(p.ip)" :class="'v-' + verdictOf(p.ip).action">AI：{{ VERDICT[verdictOf(p.ip).action] }}</div>
                      <div class="small tertiary" v-if="blockedSet.has(p.ip)">已封禁</div></td>
                    <td class="small why">{{ (verdictOf(p.ip) && verdictOf(p.ip).reason) || (p.reasons || []).slice(0, 2).join('；') || (p.bot ? '程序：' + p.bot : '普通访问') }}</td>
                    <td class="num">{{ fmtCount(p.requests) }}</td><td class="num">{{ fmtCount(p.e4xx) }}</td><td class="num">{{ p.peakMin }}</td>
                    <td class="small">{{ p.last.slice(5, 16) }}</td>
                  </tr>
                </tbody>
              </table>
              <div class="rank-empty" v-else>{{ showAll ? '没有记录的 IP' : '这段时间没有发现可疑 IP' }}</div>
            </div>
          </section>
          <section class="card" v-if="tencent">
            <header class="card-head"><h3>已在 EdgeOne 封禁</h3><span class="small tertiary">封错了点 × 解封（也要确认）</span></header>
            <p class="small secondary card-note">封禁只在 EdgeOne 上挡住这些 IP 访问你的网站，不改服务器，也不影响你用 SSH、1Panel 和 Miao Panel 管理服务器。EdgeOne 的节点和已验证的搜索引擎爬虫不会被封，封禁前会再向 EdgeOne 核对一次。</p>
            <div class="blocked" v-if="blocked.length">
              <div v-for="z in blocked" :key="z.zone" class="blocked-zone">
                <div class="small secondary">站点 {{ z.zone }}</div>
                <span class="ip-chip" v-for="ip in z.ips" :key="ip" :title="autoUntil.has(ip) ? '自动封禁，' + untilText(autoUntil.get(ip)) : ''">{{ ip }}<span class="tag auto-tag" v-if="autoUntil.has(ip)">自动</span><button class="plain icon-only" title="解除封禁" :aria-label="'解除封禁 ' + ip" @click="unblock(z.zone, ip)" :disabled="planning"><ui-icon name="close"></ui-icon></button></span>
              </div>
            </div>
            <div class="rank-empty" v-else>还没有封禁的 IP</div>
          </section>
          <section class="card" v-if="tencent && auto">
            <header class="card-head"><h3>自动封禁 <span class="risk-chip" :class="auto.settings.enabled ? 'on' : ''">{{ auto.settings.enabled ? '已开启' : '已关闭' }}</span></h3>
              <button class="plain small" v-if="auto.settings.enabled && !autoEdit" @click="runAuto" :disabled="autoBusy"><span class="spinner inline" v-if="autoBusy"></span>立即检查一次</button>
              <button class="small" v-if="!autoEdit" @click="editAuto">{{ auto.settings.enabled ? '修改规则' : '开启…' }}</button>
            </header>
            <div class="auto-body" v-if="!autoEdit">
              <p class="small" v-if="auto.settings.enabled">规则：{{ autoRule }}。随统计每 20 分钟检查一次<template v-if="auto.lastRun">；上次 {{ whenText(auto.lastRun) }}：{{ auto.lastNote }}</template>。</p>
              <p class="small secondary" v-else>开启后，每次统计更新（每 20 分钟）都会按规则在 EdgeOne 封禁 IP，到期自动解封。每次封禁和解封都会生成清单，留在「建议」和执行日志里，可以撤销。EdgeOne 节点、内网地址、已验证的搜索引擎和你列出的 IP 不会被封。</p>
              <div class="table-wrap" v-if="auto.blocked.length">
                <table class="table auto-table">
                  <thead><tr><th>IP</th><th>站点</th><th>为什么</th><th>到期</th></tr></thead>
                  <tbody><tr v-for="b in auto.blocked" :key="b.zone + b.ip"><td class="mono-ish">{{ b.ip }}</td><td>{{ b.zone }}</td><td class="small secondary">{{ b.reason || '—' }}</td><td class="small">{{ untilText(b.until) }}</td></tr></tbody>
                </table>
              </div>
              <details class="auto-events" v-if="auto.events.length">
                <summary><ui-icon name="chevron"></ui-icon>最近的记录（{{ auto.events.length }}）</summary>
                <ul class="small"><li v-for="(e, i) in auto.events.slice().reverse()" :key="i"><span class="tertiary">{{ whenText(e.at) }}</span> {{ e.text }}</li></ul>
              </details>
            </div>
            <div class="auto-form" v-else>
              <div class="row form"><span class="k">封禁哪些 IP</span><span class="v">
                <select v-model="autoForm.level" aria-label="封禁哪些 IP"><option value="high">高风险的</option><option value="medium">高风险和中风险的</option></select></span></div>
              <div class="row form"><span class="k">AI 把关</span><span class="v"><label class="check"><input type="checkbox" v-model="autoForm.requireAI"> 只封 AI 也建议封禁的</label>
                <div class="small tertiary">每个 IP 每天最多问一次 AI，会产生少量费用；AI 没配置好时不会封禁。</div></span></div>
              <div class="row form"><span class="k">封多久</span><span class="v">
                <select v-model.number="autoForm.hours" aria-label="封多久"><option :value="1">1 小时</option><option :value="24">24 小时</option><option :value="168">7 天</option><option :value="720">30 天</option><option :value="0">一直（手动解封）</option></select>
                <div class="small tertiary">到期解封后，如果它又来了，会再次封禁。</div></span></div>
              <div class="row form"><span class="k">不要封的 IP</span><span class="v">
                <textarea v-model="autoForm.allowText" rows="3" placeholder="每行一个 IP 或网段，例如你自己的 IP、公司网段" aria-label="不要自动封禁的 IP"></textarea></span></div>
              <div class="row"><span class="grow"></span>
                <button class="plain" v-if="auto.settings.enabled" @click="turnOffAuto" :disabled="autoBusy">关闭自动封禁</button>
                <button @click="autoEdit = false">取消</button>
                <button class="primary" @click="saveAuto(true)" :disabled="autoBusy">{{ auto.settings.enabled ? '保存' : '开启' }}</button></div>
            </div>
          </section>
        </template>
      </template>

      <!-- One IP: where it is and what it did -->
      <div class="drawer-mask" v-if="drawer" @click.self="drawer = null">
        <aside class="drawer" role="dialog" :aria-label="'IP ' + drawer.ip">
          <header class="drawer-head">
            <div class="grow"><div class="drawer-ip mono-ish">{{ drawer.ip }}</div><div class="small secondary">{{ drawer.place || '未知地区' }} {{ drawer.isp }}</div></div>
            <span class="risk-chip" :class="RISK[drawer.risk].cls">{{ RISK[drawer.risk].text }} · {{ drawer.score }} 分</span>
            <button class="plain icon-only" @click="drawer = null" aria-label="关闭"><ui-icon name="close"></ui-icon></button>
          </header>
          <div class="drawer-body">
            <div class="facts">
              <span class="fact ok" v-if="drawer.crawler">已验证：{{ drawer.crawler }}</span>
              <span class="fact crit" v-if="drawer.fakeCrawler">冒充搜索引擎</span>
              <span class="fact warn" v-if="drawer.edgeOne">EdgeOne 节点（不是真实访客）</span>
              <span class="fact warn" v-if="fromServer && drawer.direct > 0">直接访问服务器 {{ fmtCount(drawer.direct) }} 次（没经过 EdgeOne，EdgeOne 封禁挡不住）</span>
              <span class="fact" v-if="drawer.bot && !drawer.crawler">程序：{{ drawer.bot }}</span>
            </div>
            <div class="kv-grid">
              <div><span>请求</span><b>{{ fmtCount(drawer.requests) }}</b></div>
              <div><span>浏览网页</span><b>{{ fmtCount(drawer.pv) }}</b></div>
              <div><span>404/403</span><b>{{ fmtCount(drawer.e4xx) }}</b></div>
              <div><span>5xx</span><b>{{ fmtCount(drawer.e5xx) }}</b></div>
              <div><span>POST</span><b>{{ fmtCount(drawer.posts) }}</b></div>
              <div><span>不同地址</span><b>{{ fmtCount(drawer.paths) }}</b></div>
              <div><span>每分钟最多</span><b>{{ drawer.peakMin }}</b></div>
              <div><span>登录失败</span><b>{{ drawer.login }}</b></div>
            </div>
            <div class="drawer-sec"><h4>时间</h4><p class="small">{{ drawer.first }} 到 {{ drawer.last }}</p></div>
            <div class="drawer-sec" v-if="(drawer.reasons || []).length"><h4>判断依据</h4><ul class="small"><li v-for="r in drawer.reasons" :key="r">{{ r }}</li></ul></div>
            <div class="drawer-sec" v-if="verdictOf(drawer.ip)"><h4>AI 研判</h4><p class="small"><b>{{ VERDICT[verdictOf(drawer.ip).action] }}</b>：{{ verdictOf(drawer.ip).reason }}</p></div>
            <div class="drawer-sec"><h4>访问的网站</h4><rank-list :items="drawer.sites || []" :total="drawer.requests" :limit="5"></rank-list></div>
            <div class="drawer-sec"><h4>常访问的地址</h4><rank-list :items="drawer.topPaths || []" :total="drawer.requests" :limit="5"></rank-list></div>
            <div class="drawer-sec"><h4>浏览器标识</h4><p class="small mono-ish ua">{{ drawer.ua || '—' }}</p></div>
          </div>
          <footer class="drawer-foot">
            <button @click="askIP(drawer)"><ui-icon name="sparkles"></ui-icon>让 AI 分析</button>
            <span class="grow"></span>
            <span class="small tertiary" v-if="blockedSet.has(drawer.ip)">已封禁</span>
            <button class="primary" v-else-if="blockable(drawer)" :disabled="planning || !tencent" @click="block([drawer.ip])">封禁这个 IP</button>
            <span class="small tertiary" v-else>这个 IP 不能封禁</span>
          </footer>
        </aside>
      </div>

      <!-- The checklist to confirm -->
      <div class="sheet-mask" v-if="plan" @click.self="plan = null">
        <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
          <h2>{{ plan.title }}</h2>
          <p>勾选后点「执行」，确认后才会生效；执行后可以在这里或「建议」页撤销。</p>
          <plan-card :plan="plan" :server-name="planServerName" @done="planDone"></plan-card>
          <div class="sheet-actions"><button @click="plan = null">关闭</button></div>
        </div>
      </div>
    </template>
  </div>`,
};


const EO_RANGES = [{ h: 1, text: '1 小时' }, { h: 24, text: '24 小时' }, { h: 168, text: '7 天' }, { h: 720, text: '30 天' }];
// Reports already seen this session, by site and range, so going back to
// a view shows it at once while a fresh copy loads in the background.
const eoMemo = new Map();
const EO_FRESH_MS = 20000;

// Clearing or warming EdgeOne's cache for some domains; used on a site and
// on the EdgeOne statistics page.
export const EoCacheForm = {
  props: { domains: { type: Array, default: () => [] }, serverId: { type: Number, default: 0 } },
  emits: ['plan'],
  setup(props, { emit }) {
    const f = reactive({ domain: props.domains[0] || '', type: 'url', method: 'invalidate', targets: '', warm: '' });
    watch(() => props.domains, v => { if (!v.includes(f.domain)) f.domain = v[0] || ''; });
    const busy = ref(''), error = ref('');
    const lines = s => s.split(/[\n,，\s]+/).map(x => x.trim()).filter(Boolean);
    async function send(body) {
      busy.value = body.op; error.value = '';
      try { emit('plan', await api('POST', '/api/eo/cache/plan', { serverId: props.serverId, domain: f.domain, ...body })); }
      catch (e) { error.value = e.message; } finally { busy.value = ''; }
    }
    const purge = () => send({ op: 'purge', type: f.type, method: f.method, targets: ['url', 'prefix'].includes(f.type) ? lines(f.targets) : [] });
    const warm = () => send({ op: 'prefetch', targets: lines(f.warm) });
    return { f, busy, error, purge, warm, lines };
  },
  template: `
  <div class="eo-cache">
    <div class="group">
      <div class="row form" v-if="domains.length > 1"><span class="k">域名</span><span class="v">
        <select v-model="f.domain" aria-label="域名"><option v-for="d in domains" :key="d" :value="d">{{ d }}</option></select></span></div>
      <div class="row stack">
        <b>清除缓存</b>
        <div class="small secondary">网站更新了文件、改版后，让访客马上看到新内容。一般几分钟内在全部节点生效，不中断访问。</div>
      </div>
      <div class="row form"><span class="k">范围</span><span class="v"><span class="segmented wrap">
        <button :class="{on: f.type === 'url'}" @click="f.type = 'url'">指定网址</button>
        <button :class="{on: f.type === 'prefix'}" @click="f.type = 'prefix'">目录</button>
        <button :class="{on: f.type === 'host'}" @click="f.type = 'host'">整个域名</button>
        <button :class="{on: f.type === 'all'}" @click="f.type = 'all'">整个站点</button></span>
        <span class="small secondary block" v-if="f.type === 'host'">清除 {{ f.domain }} 下的所有缓存，之后一段时间回源会变多。</span>
        <span class="small secondary block" v-if="f.type === 'all'">清除 EdgeOne 站点里所有域名的缓存，源站压力会突然变大，尽量少用。</span></span></div>
      <div class="row form" v-if="f.type === 'url' || f.type === 'prefix'"><span class="k">{{ f.type === 'url' ? '网址' : '目录' }}</span><span class="v">
        <textarea v-model="f.targets" rows="4" spellcheck="false" autocapitalize="off" :aria-label="f.type === 'url' ? '要清除的网址' : '要清除的目录'"
          :placeholder="f.type === 'url' ? '每行一个，例如\\n/css/app.css\\nhttps://' + (f.domain || 'example.com') + '/index.html' : '每行一个，例如\\n/static/\\n/uploads/2026/'"></textarea>
        <span class="small secondary block">可以只写路径，会自动加上 https://{{ f.domain }}</span></span></div>
      <div class="row form"><span class="k">方式</span><span class="v"><span class="segmented">
        <button :class="{on: f.method === 'invalidate'}" @click="f.method = 'invalidate'">标记过期</button>
        <button :class="{on: f.method === 'delete'}" @click="f.method = 'delete'">直接删除</button></span>
        <span class="small secondary block">{{ f.method === 'invalidate' ? '节点下次访问时向源站确认有没有更新，没变就继续用（推荐）' : '下次访问一定重新从源站拉取' }}</span></span></div>
      <div class="row"><span class="grow"></span>
        <button class="primary" @click="purge" :disabled="!!busy || !f.domain || ((f.type === 'url' || f.type === 'prefix') && !lines(f.targets).length)">{{ busy === 'purge' ? '正在生成……' : '生成清除清单' }}</button></div>
    </div>
    <div class="group">
      <div class="row stack">
        <b>预热</b>
        <div class="small secondary">提前把文件缓存到 EdgeOne 节点，访客第一次访问也很快。适合发布新版本、大文件或活动页面之前。</div>
      </div>
      <div class="row form"><span class="k">网址</span><span class="v">
        <textarea v-model="f.warm" rows="4" spellcheck="false" autocapitalize="off" aria-label="要预热的网址" :placeholder="'每行一个，例如\\n/download/app.zip\\nhttps://' + (f.domain || 'example.com') + '/'"></textarea></span></div>
      <div class="row"><span class="grow"></span>
        <button class="primary" @click="warm" :disabled="!!busy || !f.domain || !lines(f.warm).length">{{ busy === 'prefetch' ? '正在生成……' : '生成预热清单' }}</button></div>
    </div>
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
  </div>`,
};

const EO_SECTIONS = [{ id: 'overview', text: '概览' }, { id: 'visitors', text: '访客' }, { id: 'content', text: '内容' }, { id: 'protect', text: '防护' }];
const EO_SERIES = {
  requests: { text: '请求', key: 'series', label: '次请求', format: fmtCount },
  flux: { text: '流量', key: 'flux', label: '流量', format: fmtBytes },
  bandwidth: { text: '带宽', key: 'bandwidth', label: '带宽', format: fmtBits },
  resp: { text: '响应时间', key: 'resp', label: '平均响应', format: v => Math.round(v) + ' ms' },
};

// EdgeOne 实时: EdgeOne's own analytics (a few minutes behind) for a site
// or one of its domains, in the same sections as 访问分析.
// EdgeOne › 防护: a site's rate limits, CC protection and acceleration
// domains. Every change is a checklist (the capabilities the AI proposes).
const EO_ACTIONS = { Deny: '拦截', JSChallenge: 'JavaScript 挑战', ManagedChallenge: '托管挑战', Monitor: '只记录', Allow: '放行' };
const EO_SENS = { Loose: '宽松', Moderate: '适中', Strict: '严格' };
const EO_PERIODS = ['10s', '30s', '1m', '5m', '10m', '1h'];
const EO_DOMAIN_STATE = { online: ['good', '已启用'], offline: ['off', '已停用'], process: ['warn', '部署中'], init: ['warn', '未生效'] };
export const EoProtect = {
  props: { domain: String, active: Boolean },
  emits: ['ask', 'security'],
  setup(props, { emit }) {
    const v = ref(null), loading = ref(false), error = ref('');
    const plan = ref(null), planning = ref(false), formError = ref('');
    const rl = reactive({ open: false, host: '', path: '', threshold: 60, period: '1m', action: 'challenge', duration: '10m' });
    const cc = reactive({ open: false, sensitivity: 'Moderate', action: 'challenge' });
    let seq = 0;
    async function load(force) {
      if (!props.domain) return;
      const n = ++seq;
      loading.value = true; error.value = '';
      const url = '/api/eo/protection?domain=' + encodeURIComponent(props.domain);
      try {
        const d = await pageGet(url, { force: force === true, fresh: d => { if (n === seq) v.value = d; } });
        if (n === seq) v.value = d;
      } catch (e) { if (n === seq) error.value = e.message; }
      finally { if (n === seq) loading.value = false; }
    }
    watch(() => [props.domain, props.active], () => { if (props.active) load(); }, { immediate: true });
    async function propose(body) {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/eo/protection/plan', { domain: v.value.zone, ...body });
        rl.open = false; cc.open = false;
      } catch (e) { formError.value = e.message; if (!rl.open && !cc.open) notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    function openRL() { Object.assign(rl, { open: true, host: '', path: '', threshold: 60, period: '1m', action: 'challenge', duration: '10m' }); formError.value = ''; }
    const submitRL = () => propose({ op: 'ratelimit_set', host: rl.host, path: rl.path.trim(), threshold: Number(rl.threshold), period: rl.period, action: rl.action, duration: rl.duration });
    const removeRule = r => propose({ op: 'ratelimit_remove', name: r.name });
    function openCC() { Object.assign(cc, { open: true, sensitivity: 'Moderate', action: 'challenge' }); formError.value = ''; }
    const submitCC = () => propose({ op: 'cc', enabled: true, sensitivity: cc.sensitivity, action: cc.action });
    const ccOff = () => propose({ op: 'cc', enabled: false });
    const toggleDomain = d => propose({ op: d.status === 'online' ? 'domain_off' : 'domain_on', name: d.name });
    const scope = r => r.host || r.path ? (r.host || '整个站点') + (r.path ? ' · 路径含 ' + r.path : '') : r.condition.length > 80 ? r.condition.slice(0, 80) + '…' : r.condition;
    function ask() {
      emit('ask', `帮我看看 EdgeOne 站点 ${v.value.zone} 的防护：限速规则、CC 防护和封禁够不够，结合最近的访问数据看有没有被刷或被攻击，需要的话给我一份清单。`);
    }
    function closePlan() { plan.value = null; load(); }
    return { v, loading, error, plan, planning, formError, rl, cc, load, openRL, submitRL, removeRule, openCC, submitCC, ccOff, toggleDomain, scope, ask, closePlan,
      EO_ACTIONS, EO_SENS, EO_PERIODS, EO_DOMAIN_STATE };
  },
  template: `
  <div class="eo-protect">
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}<button class="plain" @click="load(true)">重试</button></div>
    <div class="notice" v-if="loading && !v"><span class="spinner"></span>正在读取站点的防护设置……</div>
    <template v-if="v">
      <div class="stat-bar">
        <span class="small tertiary">站点 {{ v.zone }} 的站点级策略 · <fresh-note :data="v"></fresh-note></span>
        <span class="grow"></span>
        <button class="plain icon-only" @click="load(true)" :disabled="loading" title="刷新" aria-label="刷新防护设置"><ui-icon name="refresh"></ui-icon></button>
        <button class="primary" @click="ask"><ui-icon name="sparkles"></ui-icon>让 AI 检查</button>
      </div>
      <div class="notice" v-if="v.policyError"><ui-icon name="warn" class="st-warn"></ui-icon>读取安全策略失败：{{ v.policyError }}</div>

      <div class="group-title group-title-row">速率限制<span class="tertiary small">同一个 IP 请求太频繁就挑战或拦截</span><span class="grow"></span>
        <button class="plain small" @click="openRL" :disabled="planning || !!v.policyError"><ui-icon name="plus"></ui-icon>添加规则</button></div>
      <div class="group">
        <div class="row secondary" v-if="!v.rules.length">还没有速率限制规则。登录页、搜索、接口被刷时加一条，例如同一个 IP 每分钟超过 60 次就挑战。</div>
        <div class="row" v-for="r in v.rules" :key="r.name">
          <span class="sdot" :class="r.enabled ? 'good' : 'off'"></span>
          <div class="grow"><div>{{ r.name }}</div>
            <div class="small tertiary">{{ scope(r) }} · {{ r.period }} 内超过 {{ r.threshold }} 次 → {{ EO_ACTIONS[r.action] || r.action }}<template v-if="r.duration">（{{ r.duration }}）</template><template v-if="!r.enabled"> · 未开启</template></div></div>
          <button class="link small destructive" @click="removeRule(r)" :disabled="planning">删除</button>
        </div>
      </div>

      <div class="group-title group-title-row">CC 防护<span class="tertiary small">自适应频控：按平时的访问基线自动识别攻击</span></div>
      <div class="group" v-if="!v.policyError">
        <div class="row">
          <span class="sdot" :class="v.cc.enabled ? 'good' : 'off'"></span>
          <div class="grow">{{ v.cc.enabled ? '已开启' : '未开启' }}<span class="small tertiary" v-if="v.cc.enabled"> · 灵敏度{{ EO_SENS[v.cc.sensitivity] || v.cc.sensitivity }} · {{ EO_ACTIONS[v.cc.action] || v.cc.action }}</span></div>
          <button class="small" v-if="!v.cc.enabled" @click="openCC" :disabled="planning">开启</button>
          <template v-else><button class="link small" @click="openCC" :disabled="planning">修改</button><button class="link small destructive" @click="ccOff" :disabled="planning">关闭</button></template>
        </div>
        <div class="row small secondary" v-if="v.blocked">已经封禁 {{ v.blocked }} 个 IP，在「安全」页查看和解封。</div>
      </div>

      <div class="group-title">加速域名</div>
      <div class="notice" v-if="v.domainError"><ui-icon name="warn" class="st-warn"></ui-icon>{{ v.domainError }}</div>
      <div class="group">
        <div class="row secondary" v-if="!v.domains.length && !v.domainError">这个站点还没有加速域名。</div>
        <div class="row" v-for="d in v.domains" :key="d.name">
          <span class="sdot" :class="(EO_DOMAIN_STATE[d.status] || ['off'])[0]"></span>
          <div class="grow"><div>{{ d.name }}</div><div class="small tertiary">{{ (EO_DOMAIN_STATE[d.status] || ['', d.status])[1] }} · 回源 {{ d.origin || '—' }} · {{ d.https ? 'HTTPS 已开启' : '没有 HTTPS' }}</div></div>
          <button class="link small" :class="{ destructive: d.status === 'online' }" v-if="d.status === 'online' || d.status === 'offline'" @click="toggleDomain(d)" :disabled="planning">{{ d.status === 'online' ? '停用' : '启用' }}</button>
        </div>
      </div>
    </template>

    <!-- A rate limiting rule -->
    <div class="sheet-mask" v-if="rl.open" @click.self="rl.open = false">
      <div class="sheet" role="dialog" aria-label="添加速率限制">
        <h2>添加速率限制</h2>
        <p>按访客 IP 统计请求次数，超过阈值就处理。阈值要比正常访客高得多；先用「挑战」，真人浏览器能自动通过。</p>
        <div class="group">
          <div class="row form"><span class="k">统计哪里</span><span class="v"><select v-model="rl.host" aria-label="统计哪个域名"><option value="">整个站点 {{ v.zone }}</option><option v-for="d in v.domains" :key="d.name" :value="d.name">只统计 {{ d.name }}</option></select></span></div>
          <div class="row form"><span class="k">路径包含</span><span class="v"><input v-model="rl.path" placeholder="可以不填，如 /wp-login.php 或 /api/" aria-label="路径" autocomplete="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">阈值</span><span class="v eo-rl-threshold"><select v-model="rl.period" aria-label="统计周期"><option v-for="p in EO_PERIODS" :key="p" :value="p">{{ p }}</option></select>
            <span class="secondary">内超过</span><input type="number" min="1" max="100000" v-model="rl.threshold" aria-label="次数"><span class="secondary">次</span></span></div>
          <div class="row form"><span class="k">超过后</span><span class="v"><span class="segmented">
            <button :class="{on: rl.action === 'challenge'}" @click="rl.action = 'challenge'">挑战</button><button :class="{on: rl.action === 'deny'}" @click="rl.action = 'deny'">拦截</button><button :class="{on: rl.action === 'monitor'}" @click="rl.action = 'monitor'">只记录</button></span></span></div>
          <div class="row form"><span class="k">持续</span><span class="v"><span class="segmented">
            <button v-for="d in ['10m', '1h', '1d']" :key="d" :class="{on: rl.duration === d}" @click="rl.duration = d">{{ {'10m': '10 分钟', '1h': '1 小时', '1d': '1 天'}[d] }}</button></span></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="rl.open = false">取消</button>
          <button class="primary" @click="submitRL" :disabled="planning || !(Number(rl.threshold) > 0)">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- CC protection -->
    <div class="sheet-mask" v-if="cc.open" @click.self="cc.open = false">
      <div class="sheet" role="dialog" aria-label="CC 防护">
        <h2>CC 防护</h2>
        <p>EdgeOne 学习网站平时的访问量，自动识别异常的高频访问并处理。个人版等套餐可能不支持。</p>
        <div class="group">
          <div class="row form"><span class="k">灵敏度</span><span class="v"><span class="segmented">
            <button v-for="(t, k) in EO_SENS" :key="k" :class="{on: cc.sensitivity === k}" @click="cc.sensitivity = k">{{ t }}</button></span></span></div>
          <div class="row form"><span class="k">识别到后</span><span class="v"><span class="segmented">
            <button :class="{on: cc.action === 'challenge'}" @click="cc.action = 'challenge'">挑战</button><button :class="{on: cc.action === 'deny'}" @click="cc.action = 'deny'">拦截</button><button :class="{on: cc.action === 'monitor'}" @click="cc.action = 'monitor'">只记录</button></span></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="cc.open = false">取消</button>
          <button class="primary" @click="submitCC" :disabled="planning">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效；执行后可以撤销。</p>
        <plan-card :plan="plan" server-name="EdgeOne" @done="load(true)"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};

export const EoStats = {
  props: { configured: Boolean, active: Boolean },
  emits: ['ask', 'settings', 'origin'],
  setup(props, { emit }) {
    const sites = ref([]);
    const domain = ref(pref('miao.eoDomain', ''));
    const hours = ref(Number(pref('miao.eoHours', '24')) || 24);
    const section = ref(pref('miao.eoSection', 'overview'));
    const series = ref('requests');
    const data = ref(null);
    const loading = ref(false);    // nothing to show yet
    const refreshing = ref(false); // updating what is shown, quietly
    const error = ref('');
    const updatedAt = ref(0);
    let seq = 0;
    watch(hours, v => setPref('miao.eoHours', String(v)));
    watch(section, v => setPref('miao.eoSection', v));
    watch(domain, v => { if (v) setPref('miao.eoDomain', v); });

    async function loadSites(force) {
      if (!props.configured) return;
      const show = s => {
        sites.value = s;
        if (!s.includes(domain.value)) domain.value = s.length ? s[0] : '';
      };
      try { show(await pageGet('/api/eo/sites', { force: force === true, fresh: show })); } catch (e) { error.value = e.message; }
    }
    const url = (d, h, extra) => `/api/eo/analytics?domain=${encodeURIComponent(d)}&hours=${h}${extra || ''}`;
    function remember(d, h, r) {
      const at = Date.parse(r.checkedAt) || Date.now();
      eoMemo.set(d + '|' + h, { data: r, at });
      return at;
    }
    // load shows what is remembered for this view at once (or the copy the
    // server keeps warm), then fetches a fresh one unless it is only
    // seconds old; force skips every cache.
    async function load(force) {
      if (!domain.value) return;
      const d = domain.value, h = hours.value;
      let memo = eoMemo.get(d + '|' + h);
      data.value = memo ? memo.data : null;
      updatedAt.value = memo ? memo.at : 0;
      const mine = ++seq;
      // A request this one replaces never clears its flags: start clean.
      error.value = ''; loading.value = false; refreshing.value = false;
      if (!memo && !force) {
        loading.value = true;
        try {
          const r = await api('GET', url(d, h, '&cached=1'));
          if (mine !== seq) return;
          updatedAt.value = remember(d, h, r);
          data.value = r;
          memo = eoMemo.get(d + '|' + h);
        } catch (e) {
          if (mine === seq) { error.value = e.message; loading.value = false; }
          return;
        }
        loading.value = false;
      }
      if (!force && memo && Date.now() - memo.at < EO_FRESH_MS) { prefetch(); return; }
      (data.value ? refreshing : loading).value = true;
      try {
        const r = await api('GET', url(d, h, force ? '&refresh=1' : ''));
        const at = remember(d, h, r);
        if (mine === seq) { data.value = r; updatedAt.value = at; }
      } catch (e) { if (mine === seq) error.value = e.message; }
      finally { if (mine === seq) { loading.value = false; refreshing.value = false; } }
      prefetch();
    }
    // The other ranges load one after another in the background, so
    // switching between them is instant.
    let prefetching = false;
    async function prefetch() {
      if (prefetching || !domain.value) return;
      prefetching = true;
      const d = domain.value;
      try {
        for (const r of EO_RANGES) {
          const m = eoMemo.get(d + '|' + r.h);
          if (r.h === hours.value || (m && Date.now() - m.at < 5 * 60 * 1000)) continue;
          try { remember(d, r.h, await api('GET', url(d, r.h, '&cached=1'))); } catch { break; }
        }
      } finally { prefetching = false; }
    }
    // While the page is open it keeps itself up to date.
    const every = computed(() => hours.value <= 1 ? 30000 : 60000);
    let timer = null;
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    function start() { stop(); timer = setInterval(() => { if (document.visibilityState === 'visible') load(false); }, every.value); }
    watch([domain, hours], () => load(false));
    watch(every, () => { if (props.active) start(); });
    watch(() => props.active, on => { if (on) { load(false); start(); } else stop(); });
    watch(() => props.configured, v => { if (v) loadSites(); });
    onMounted(async () => { await loadSites(); if (props.active) { load(false); start(); } });
    onUnmounted(stop);

    const rangeText = computed(() => (EO_RANGES.find(r => r.h === hours.value) || {}).text || '');
    const tops = k => (data.value && data.value.tops && data.value.tops[k]) || [];
    // Rankings as rank-list rows: codes read in words (US is 美国, 404 is 找不到).
    function rank(k) {
      return tops(k).map(t => {
        if (k === 'country' || k === 'device') return { value: t.label || t.key, count: t.value, note: t.label && k === 'country' ? t.key : '' };
        if (k === 'referer' && (t.key === '' || t.key === '-')) return { value: '（直接访问）', count: t.value, note: '' };
        return { value: t.key, count: t.value, note: t.label || '' };
      });
    }
    const errors = computed(() => {
      let e4 = 0, e5 = 0;
      for (const t of tops('status')) { const c = Number(t.key); if (c >= 400 && c < 500) e4 += t.value; else if (c >= 500) e5 += t.value; }
      return { e4, e5 };
    });
    const hit = computed(() => data.value && data.value.hitRatio >= 0 ? Math.round(data.value.hitRatio * 1000) / 10 : null);
    // Against the same length of time just before.
    function change(key, prevKey) {
      const d = data.value;
      if (!d || !(d[prevKey] > 0)) return null;
      return Math.round((d[key] - d[prevKey]) / d[prevKey] * 100);
    }
    const pct = (a, b) => b > 0 ? (a / b * 100).toFixed(1) + '%' : '—';
    const alerts = computed(() => {
      const d = data.value, out = [];
      if (!d || !d.requests) return out;
      const tls525 = tops('status').find(t => String(t.key) === '525');
      if (tls525 && tls525.value > 0) out.push({ level: 'warn', text: `EdgeOne 出现 ${fmtCount(tls525.value)} 次 525（与源站 TLS 握手失败）。请检查源站证书和 HTTPS 端口；必要时可在解析页临时切换回源协议。`, go: 'dns' });
      const { e5 } = errors.value;
      if (d.requests > 100 && e5 / d.requests > 0.01) out.push({ level: 'warn', text: `源站出错（5xx）${fmtCount(e5)} 次，占请求的 ${pct(e5, d.requests)}，看看源站是不是有问题`, go: 'content' });
      const up = change('requests', 'prevRequests');
      if (up !== null && up >= 200 && d.requests > 1000) out.push({ level: 'warn', text: `请求数比前 ${rangeText.value}多了 ${up}%，看看是不是被刷或者被攻击`, go: 'visitors' });
      if (d.avgRespMs > 1500) out.push({ level: 'warn', text: `平均响应 ${d.avgRespMs} ms，访问偏慢` });
      if (hit.value !== null && hit.value < 30 && d.bytes > 100 * 1024 * 1024) out.push({ level: 'info', text: `缓存命中率只有 ${hit.value}%：网页等动态内容不缓存是正常的；如果流量主要是图片、脚本，可以检查 EdgeOne 的缓存规则` });
      return out;
    });
    const chart = computed(() => {
      const d = data.value, s = EO_SERIES[series.value];
      if (!d) return { points: [], more: [] };
      return {
        points: d[s.key] || [], label: s.label, format: s.format,
        more: Object.entries(EO_SERIES).filter(([k]) => k !== series.value).map(([, o]) => ({ label: o.label, points: d[o.key] || [], format: o.format })),
      };
    });
    const rows = computed(() => {
      const d = data.value;
      if (!d || !d.series) return [];
      return d.series.map((p, i) => ({ t: p.t, requests: p.v, flux: d.flux && d.flux[i] ? d.flux[i].v : null,
        bandwidth: d.bandwidth && d.bandwidth[i] ? d.bandwidth[i].v : null, resp: d.resp && d.resp[i] ? d.resp[i].v : null })).reverse();
    });
    const pickDomain = v => { if (sites.value.includes(v)) domain.value = v; else notify(v + ' 不在站点列表里', 'ok'); };
    function ask() {
      emit('ask', `分析一下 ${domain.value} 最近${rangeText.value}的 EdgeOne 访问情况：请求和流量有没有异常变化，缓存命中率和响应时间怎么样，出错多不多，主要是谁在访问、访问了什么，有没有需要处理的问题？`);
    }
    const askIP = ip => emit('ask', `IP ${ip} 最近${rangeText.value}访问 ${domain.value} 很多，帮我看看它在做什么，是正常访问还是爬虫、攻击，要不要封禁？`);
    const timeText = t => new Date(t * 1000).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    // Clearing or warming the cache of the site shown.
    const cacheOpen = ref(false), cachePlan = ref(null);
    const onCachePlan = p => { cacheOpen.value = false; cachePlan.value = p; };
    return { sites, domain, hours, section, series, data, loading, refreshing, error, updatedAt, every, load, loadSites, ask, askIP, hit, errors, change, pct,
      alerts, chart, rows, rank, tops, pickDomain, rangeText, EO_RANGES, EO_SECTIONS, EO_SERIES, fmtCount, fmtBytes, fmtBits, timeText, clockText,
      cacheOpen, cachePlan, onCachePlan };
  },
  template: `
  <div class="vs">
    <div class="group" v-if="!configured">
      <div class="row"><ui-icon name="info" class="lg" style="color: var(--accent)"></ui-icon><div class="grow">EdgeOne 实时统计来自腾讯云，需要先填写腾讯云密钥。</div><button @click="$emit('settings')">去设置</button></div>
    </div>
    <template v-else>
      <div class="stat-bar">
        <label class="field"><span>站点</span>
          <select v-model="domain" aria-label="站点或域名" :disabled="!sites.length"><option v-for="s in sites" :key="s" :value="s">{{ s }}</option></select></label>
        <span class="segmented" role="tablist" aria-label="时间">
          <button v-for="r in EO_RANGES" :key="r.h" role="tab" :aria-selected="hours === r.h" :class="{ on: hours === r.h }" @click="hours = r.h">{{ r.text }}</button>
        </span>
        <span class="grow"></span>
        <span class="small tertiary live-note" v-if="updatedAt">
          <span class="spinner inline" v-if="refreshing"></span>更新于 {{ clockText(updatedAt) }} · {{ every === 30000 ? '每 30 秒' : '每分钟' }}自动更新
        </span>
        <button class="plain" @click="load(true); loadSites(true)" :disabled="loading || refreshing || !domain" title="重新读取"><ui-icon name="refresh"></ui-icon>刷新</button>
        <button @click="cacheOpen = true" :disabled="!domain"><ui-icon name="bolt"></ui-icon>清除 / 预热缓存</button>
        <button class="primary" @click="ask" :disabled="!domain"><ui-icon name="sparkles"></ui-icon>让 AI 分析</button>
      </div>
      <p class="source-note small tertiary">腾讯云 EdgeOne 自己的统计，有几分钟延迟{{ hours === 1 ? '（最近 1 小时按分钟统计，最右边几分钟可能还在补齐）' : '' }}。访客地区、IP 行为和风险在「访问分析」里。</p>

      <nav class="subtabs" role="tablist">
        <button v-for="s in EO_SECTIONS" :key="s.id" role="tab" :aria-selected="section === s.id" :class="{ on: section === s.id }" @click="section = s.id">{{ s.text }}</button>
      </nav>

      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="group" v-if="!sites.length && !error && !loading"><div class="row secondary">EdgeOne 里还没有站点。</div></div>
      <div class="notice" v-if="!data && loading && section !== 'protect'"><span class="spinner"></span>正在读取 EdgeOne 数据……</div>

      <eo-protect v-if="section === 'protect' && domain" :domain="domain" :active="active" @ask="$emit('ask', $event)"></eo-protect>

      <template v-if="data && section !== 'protect'">
        <template v-if="section === 'overview'">
          <div class="alerts" v-if="alerts.length">
            <div class="alert" v-for="(a, i) in alerts" :key="i" :class="'al-' + a.level">
              <ui-icon :name="a.level === 'warn' ? 'warn' : 'info'"></ui-icon><span class="grow">{{ a.text }}</span>
              <button class="link small" v-if="a.go" @click="a.go === 'dns' ? $emit('origin') : section = a.go">{{ a.go === 'dns' ? '回源设置' : '查看' }}</button>
            </div>
          </div>
          <div class="kpi-group">
            <div class="kpi-title">访问量</div>
            <div class="tiles three">
              <div class="tile"><div class="label">请求数</div><div class="value">{{ fmtCount(data.requests) }}</div>
                <div class="sub" v-if="change('requests', 'prevRequests') !== null" :title="'和再往前 ' + rangeText + '相比'">
                  <span :class="change('requests', 'prevRequests') >= 0 ? 'up' : 'down'">{{ change('requests', 'prevRequests') >= 0 ? '↑' : '↓' }} {{ Math.abs(change('requests', 'prevRequests')) }}%</span> 较前 {{ rangeText }}</div>
                <div class="sub" v-else>{{ data.domain }}</div></div>
              <div class="tile"><div class="label">流量</div><div class="value">{{ fmtBytes(data.bytes) }}</div>
                <div class="sub" v-if="change('bytes', 'prevBytes') !== null">
                  <span :class="change('bytes', 'prevBytes') >= 0 ? 'up' : 'down'">{{ change('bytes', 'prevBytes') >= 0 ? '↑' : '↓' }} {{ Math.abs(change('bytes', 'prevBytes')) }}%</span> 较前 {{ rangeText }}</div>
                <div class="sub" v-else>EdgeOne 发给访客</div></div>
              <div class="tile"><div class="label">峰值带宽</div><div class="value">{{ fmtBits(data.peakBps) }}</div><div class="sub">这段时间最高</div></div>
            </div>
          </div>
          <div class="kpi-group">
            <div class="kpi-title">质量</div>
            <div class="tiles three">
              <div class="tile"><div class="label">缓存命中率</div><div class="value">{{ hit === null ? '—' : hit + '%' }}</div>
                <div class="meter" v-if="hit !== null" role="meter" :aria-valuenow="hit" aria-valuemin="0" aria-valuemax="100" aria-label="缓存命中率"><div :style="{ width: hit + '%' }"></div></div>
                <div class="sub">按流量，越高源站越轻松</div></div>
              <div class="tile"><div class="label">平均响应</div><div class="value">{{ data.avgRespMs }} ms</div><div class="sub">EdgeOne 回应访客用的时间</div></div>
              <div class="tile"><div class="label">错误率</div><div class="value">{{ pct(errors.e4 + errors.e5, data.requests) }}</div><div class="sub">4xx {{ fmtCount(errors.e4) }} · 5xx {{ fmtCount(errors.e5) }}</div></div>
            </div>
          </div>

          <section class="card">
            <header class="card-head">
              <h3>走势</h3>
              <span class="segmented small">
                <button v-for="(o, k) in EO_SERIES" :key="k" :class="{ on: series === k }" @click="series = k">{{ o.text }}</button>
              </span>
            </header>
            <line-chart v-if="chart.points.length" :points="chart.points" :more="chart.more" :label="chart.label" :format="chart.format" :span="hours" partial></line-chart>
            <div class="rank-empty" v-else>这段时间没有访问数据</div>
            <details class="card-foot" v-if="rows.length">
              <summary><ui-icon name="chevron"></ui-icon>明细</summary>
              <div class="table-wrap">
                <table class="table visit-table">
                  <thead><tr><th>时间</th><th class="num">请求</th><th class="num">流量</th><th class="num">带宽</th><th class="num">平均响应</th></tr></thead>
                  <tbody><tr v-for="r in rows" :key="r.t"><td>{{ timeText(r.t) }}</td><td class="num">{{ fmtCount(r.requests) }}</td>
                    <td class="num">{{ r.flux === null ? '—' : fmtBytes(r.flux) }}</td><td class="num">{{ r.bandwidth === null ? '—' : fmtBits(r.bandwidth) }}</td>
                    <td class="num">{{ r.resp === null ? '—' : Math.round(r.resp) + ' ms' }}</td></tr></tbody>
                </table>
              </div>
            </details>
          </section>

          <div class="card-grid three">
            <section class="card"><header class="card-head"><h3>热门路径</h3><button class="link small" @click="section = 'content'">全部</button></header>
              <rank-list :items="rank('url')" :total="data.requests" :limit="5" :expandable="false"></rank-list></section>
            <section class="card"><header class="card-head"><h3>国家/地区</h3><button class="link small" @click="section = 'visitors'">全部</button></header>
              <rank-list :items="rank('country')" :total="data.requests" :limit="5" :expandable="false"></rank-list></section>
            <section class="card"><header class="card-head"><h3>状态码</h3><button class="link small" @click="section = 'content'">全部</button></header>
              <rank-list :items="rank('status')" :total="data.requests" :limit="5" :expandable="false"></rank-list></section>
          </div>
          <section class="card" v-if="tops('domain').length > 1">
            <header class="card-head"><h3>各域名</h3><span class="small tertiary">按请求数，点一行只看这个域名</span></header>
            <rank-list :items="rank('domain')" :total="data.requests" clickable @pick="pickDomain"></rank-list>
          </section>
        </template>

        <div class="card-grid" v-if="section === 'visitors'">
          <section class="card"><header class="card-head"><h3>国家/地区</h3><span class="small tertiary">按请求数</span></header>
            <rank-list :items="rank('country')" :total="data.requests"></rank-list></section>
          <section class="card"><header class="card-head"><h3>访问最多的 IP</h3><span class="small tertiary">点一行让 AI 看看它在做什么</span></header>
            <rank-list :items="rank('ip')" :total="data.requests" clickable @pick="askIP"></rank-list></section>
          <section class="card"><header class="card-head"><h3>来源</h3><span class="small tertiary">Referer，按请求数</span></header>
            <rank-list :items="rank('referer')" :total="data.requests"></rank-list></section>
          <section class="card"><header class="card-head"><h3>设备</h3></header>
            <rank-list :items="rank('device')" :total="data.requests"></rank-list></section>
          <section class="card"><header class="card-head"><h3>浏览器</h3></header>
            <rank-list :items="rank('browser')" :total="data.requests"></rank-list></section>
        </div>

        <div class="card-grid" v-if="section === 'content'">
          <section class="card"><header class="card-head"><h3>热门路径</h3><span class="small tertiary">按请求数，含图片和脚本</span></header>
            <rank-list :items="rank('url')" :total="data.requests"></rank-list></section>
          <section class="card"><header class="card-head"><h3>状态码</h3><span class="small tertiary">4xx 多半是扫描或死链，5xx 是源站出错</span></header>
            <rank-list :items="rank('status')" :total="data.requests"></rank-list></section>
          <section class="card" v-if="tops('domain').length"><header class="card-head"><h3>各域名</h3><span class="small tertiary">点一行只看这个域名</span></header>
            <rank-list :items="rank('domain')" :total="data.requests" clickable @pick="pickDomain"></rank-list></section>
        </div>
      </template>
    </template>

    <div class="sheet-mask" v-if="cacheOpen" @click.self="cacheOpen = false">
      <div class="sheet" role="dialog" aria-label="清除或预热缓存">
        <h2>{{ domain }} 的缓存</h2>
        <p>会先生成清单，确认后才提交给 EdgeOne。</p>
        <eo-cache-form :domains="[domain]" @plan="onCachePlan"></eo-cache-form>
        <div class="sheet-actions"><button @click="cacheOpen = false">关闭</button></div>
      </div>
    </div>
    <div class="sheet-mask" v-if="cachePlan" @click.self="cachePlan = null">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ cachePlan.title }}</h2>
        <p>勾选后点「执行」，确认后才会提交。</p>
        <plan-card :plan="cachePlan" server-name="腾讯云"></plan-card>
        <div class="sheet-actions"><button @click="cachePlan = null">关闭</button></div>
      </div>
    </div>
  </div>`,
};

