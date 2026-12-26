/* Miao Panel web UI shell. Modular native ES modules + vendored Vue 3 (no build step). */
import {
  api, pageGet, metaOf, toast, notify, pref, setPref, esc, md,
  ICONS, UiIcon, MiaoLogo, FreshNote, PlanCard, ExecLog, LineChart, RankList,
  planPlace, mbText, gbText, fmtCount, fmtBytes, fmtBits, clockText, whenText, certCovers,
} from './modules/api-client.js';
import { CloudflareZonesPanel, cfSslMeta } from './modules/cloudflare.js';
import { CloudAuditPage } from './modules/cloud-audit.js';
import { SiteMigrationWizard } from './modules/migration.js';
import { TerminalPage } from './modules/terminal.js';
import { BaizeStats, VisitStats, EoCacheForm, EoProtect, EoStats } from './modules/analytics-eo.js';
import { StoragePage, FilePage } from './modules/files-storage.js';
import { InstallApp, LoginApp, AccountPanel } from './modules/auth-account.js';

const { createApp, ref, reactive, computed, watch, onMounted, onUnmounted, nextTick, inject, provide } = Vue;

// In Miao Panel's own window, links that would open a new window go to
// the system browser instead.
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[target="_blank"]');
  if (!a || typeof window.miaoOpenExternal !== 'function') return;
  e.preventDefault();
  Promise.resolve(window.miaoOpenExternal(a.href)).catch(err => notify(String(err), 'error'));
});

const LEVEL_ICON = { ok: 'check', warn: 'warn', crit: 'alert', info: 'info' };
const LEVEL_RANK = { crit: 0, warn: 1, info: 2, ok: 3 };
const rankOf = l => LEVEL_RANK[l] ?? 2; // unknown counts as info
const CERT_SHOWS = [{ id: 'all', text: '全部' }, { id: 'attention', text: '需要处理' }, { id: 'manual', text: '不会自动续签' }];
const CERT_SORTS = [{ id: 'urgent', text: '最紧急在前' }, { id: 'expiry', text: '最先到期' }, { id: 'domain', text: '按域名' }];
const byStr = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const nullsLast = (a, b) => a == null ? (b == null ? 0 : 1) : b == null ? -1 : a - b;
const expiryMs = x => { const t = x && x.notAfter ? Date.parse(x.notAfter) : NaN; return Number.isFinite(t) ? t : null; };
// Domains sort by the registered name, a parent before its subdomains:
// *.miao.club, miao.club, www.miao.club, blog.miao.club, sakura.vin, ...
function domainKey(d) {
  let h = String(d || '').toLowerCase().trim().replace(/\.$/, '');
  if (h.startsWith('*.')) h = h.slice(2);
  if (h.startsWith('www.')) h = h.slice(4);
  const p = h.split('.');
  const n = p.length > 2 && /^(com|net|org|gov|edu|ac|co)\.[a-z]{2}$/.test(p.slice(-2).join('.')) ? 3 : 2;
  return [p.slice(-n).join('.'), p.slice(0, -n).reverse().join('.')];
}
const cmpDomain = (a, b) => {
  const x = domainKey(a), y = domainKey(b);
  return byStr(x[0], y[0]) || byStr(x[1], y[1]) || byStr(String(a).toLowerCase(), String(b).toLowerCase()) || byStr(a, b);
};
// coversHost is covers() in certgroups.go: *.miao.club covers blog.miao.club.
function coversHost(names, host) {
  if (!host.includes('.') || host.includes('*')) return false;
  return (names || []).some(n => {
    n = String(n).toLowerCase();
    if (n === host) return true;
    if (!n.startsWith('*.') || !host.endsWith(n.slice(1))) return false;
    const rest = host.slice(0, host.length - (n.length - 1));
    return rest !== '' && !rest.includes('.');
  });
}
// normNeedle makes a pasted address searchable: https://Blog.Sakura.vin:443/x → blog.sakura.vin.
function normNeedle(q) {
  let s = String(q || '').trim().toLowerCase().replace(/[。．]/g, '.');
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.split(/[/?#]/)[0];
  if (s.includes('.')) s = s.replace(/:\d+$/, '');
  return s.trim();
}
const leftText = d => d == null ? '' : d > 0 ? `剩 ${d} 天` : d === 0 ? '不到 1 天' : '已过期';

const CertPage = {
  props: { configured: Boolean, active: Boolean },
  emits: ['ask', 'settings'],
  setup(props, { emit }) {
    const data = ref(null);
    const loading = ref(false);
    const error = ref('');
    const loadedAt = ref(0);
    let seq = 0;
    // The server answers at once with the last overview it has, even one
    // from before Miao Panel restarted; if that is old it is shown while a
    // new one is gathered (refreshing), then replaced.
    async function load(refresh) {
      const n = ++seq;
      loading.value = true; error.value = '';
      try {
        let d = await api('GET', '/api/certificates' + (refresh ? '?refresh=1' : ''));
        if (n !== seq) return;
        data.value = d;
        if (d.refreshing) {
          d = await api('GET', '/api/certificates?wait=1');
          if (n !== seq) return;
          data.value = d;
        }
        loadedAt.value = Date.now();
      } catch (e) { if (n === seq) error.value = e.message; }
      finally { if (n === seq) loading.value = false; }
    }
    onMounted(() => load(false));
    watch(() => props.active, on => { if (on && !loading.value && Date.now() - loadedAt.value > 5 * 60 * 1000) load(false); });
    const groups = computed(() => (data.value && data.value.groups) || []);
    const live = computed(() => (data.value && data.value.live) || []);
    const noHttps = computed(() => (data.value && data.value.noHttps) || []);
    const inUse = computed(() => groups.value.flatMap(g => g.certs).filter(c => c.inUse));
    const counts = computed(() => ({
      total: inUse.value.length,
      auto: inUse.value.filter(c => c.autoRenew).length,
      soon: inUse.value.filter(c => c.daysLeft != null && c.daysLeft >= 0 && c.daysLeft < 30 && !c.autoRenew).length,
      // A site whose bad certificate is already counted is not counted again.
      bad: groups.value.filter(g => g.level === 'crit').length + live.value.filter(l => l.level === 'crit' && !problemServed.value.has(l.domain)).length,
    }));

    // Filters are not remembered, so one left on can never hide a new
    // problem after a restart; the sort is.
    const q = ref('');
    const show = ref('all');
    const s0 = pref('miao.certSort', 'urgent');
    const sort = ref(CERT_SORTS.some(s => s.id === s0) ? s0 : 'urgent');
    watch(sort, v => setPref('miao.certSort', v));
    const needle = computed(() => normNeedle(q.value));
    const filtered = computed(() => needle.value !== '' || show.value !== 'all');
    const reveal = ref(new Set()); // domains whose card also shows the rows filtered out
    watch([needle, show], () => { reveal.value = new Set(); });
    function toggleReveal(d) { const s = new Set(reveal.value); s.has(d) ? s.delete(d) : s.add(d); reveal.value = s; }
    function clearFilters() { q.value = ''; show.value = 'all'; }

    // What a search looks at: the certificate's domains, and (without
    // spanning fields) its issuer, status, renewal and where it is kept, so
    // server names, EdgeOne, 腾讯云, 过期 all work.
    const hostHay = (g, c) => [g.domain, ...(c.names || []), ...(c.usedBy || []), ...(c.edgeOne || []), ...(c.servedOn || [])].join('\n').toLowerCase();
    const infoHay = c => [c.issuer || '', c.status || '', c.renew || '', ...(c.copies || []).map(p => p.where || '')].join('\n').toLowerCase();
    const matchCert = (g, c) => { const n = needle.value; return !n || hostHay(g, c).includes(n) || infoHay(c).includes(n) || coversHost(c.names, n); };
    // The rows that put a domain under 需要处理 (as in certgroups.go).
    const isProblem = (g, c) => (c.level === 'crit' || c.level === 'warn') && (c.inUse || !g.certs.some(x => x.inUse));
    const isManual = c => c.inUse && !c.autoRenew;
    const passShow = (g, c) => show.value === 'all' || (show.value === 'attention' ? isProblem(g, c) : isManual(c));
    const pass = (g, c) => matchCert(g, c) && passShow(g, c);

    // A card per domain with its matching certificates; sections follow the
    // whole domain, so a card never jumps while typing.
    function viewOf(g) {
      const ok = g.certs.filter(c => pass(g, c));
      const open = reveal.value.has(g.domain);
      const used = ok.filter(c => c.inUse);
      const times = (used.length ? used : ok).map(expiryMs).filter(t => t != null);
      return { g, ok: ok.length, certs: open ? g.certs : ok, open, hidden: g.certs.length - ok.length, when: times.length ? Math.min(...times) : null };
    }
    function cmpView(a, b) {
      const lv = rankOf(a.g.level) - rankOf(b.g.level), dm = cmpDomain(a.g.domain, b.g.domain);
      if (sort.value === 'expiry') return nullsLast(a.when, b.when) || lv || dm;
      if (sort.value === 'domain') return dm || lv;
      return lv || nullsLast(a.when, b.when) || dm;
    }
    const sectionOf = g => g.level === 'crit' || g.level === 'warn' ? 'attention' : g.certs.some(c => c.inUse) ? 'fine' : 'unused';
    const views = computed(() => groups.value.map(viewOf).filter(v => v.ok > 0));
    const attentionV = computed(() => views.value.filter(v => sectionOf(v.g) === 'attention').sort(cmpView));
    const fineV = computed(() => views.value.filter(v => sectionOf(v.g) === 'fine').sort(cmpView));
    const unusedV = computed(() => views.value.filter(v => sectionOf(v.g) === 'unused').sort(cmpView));
    const unusedOpen = ref(false);
    watch(() => !!needle.value && unusedV.value.length > 0, on => { if (on) unusedOpen.value = true; });

    // 实际访问到的证书: a search for a server name, issuer or status also
    // lists the sites its certificates serve.
    const linked = computed(() => {
      const n = needle.value, out = new Set();
      if (!n) return out;
      for (const g of groups.value) for (const c of g.certs) {
        if (infoHay(c).includes(n)) [...(c.usedBy || []), ...(c.edgeOne || []), ...(c.servedOn || [])].forEach(d => out.add(d));
      }
      return out;
    });
    const manualServed = computed(() => {
      const out = new Set();
      for (const g of groups.value) for (const c of g.certs) if (matchCert(g, c) && isManual(c)) (c.servedOn || []).forEach(d => out.add(d));
      return out;
    });
    const liveMatch = l => { const n = needle.value; return !n || [l.domain, l.issuer || '', l.status || ''].join('\n').toLowerCase().includes(n) || linked.value.has(l.domain); };
    const livePass = l => liveMatch(l) && (show.value === 'all' || (show.value === 'attention' ? l.level === 'crit' || l.level === 'warn' : manualServed.value.has(l.domain)));
    function cmpLive(a, b) {
      const lv = rankOf(a.level) - rankOf(b.level), dm = cmpDomain(a.domain, b.domain), ex = nullsLast(expiryMs(a), expiryMs(b));
      if (sort.value === 'expiry') return ex || lv || dm;
      if (sort.value === 'domain') return dm;
      return lv || ex || dm;
    }
    const liveShown = computed(() => live.value.filter(livePass).sort(cmpLive));
    const noHttpsShown = computed(() => show.value !== 'all' ? [] : noHttps.value
      .filter(e => !needle.value || (e.domain + '\n' + (e.where || '')).toLowerCase().includes(needle.value))
      .sort((a, b) => cmpDomain(a.domain, b.domain)));

    // Problems counted once each: a problem certificate, or a site with a
    // bad certificate that no problem certificate explains (one it is used
    // on or was served by).
    const problemServed = computed(() => {
      const s = new Set();
      for (const g of groups.value) for (const c of g.certs) {
        if (isProblem(g, c)) [...(c.usedBy || []), ...(c.edgeOne || []), ...(c.servedOn || [])].forEach(d => s.add(d));
      }
      return s;
    });
    const liveOnly = l => (l.level === 'crit' || l.level === 'warn') && !problemServed.value.has(l.domain);
    const tally = computed(() => {
      let attention = 0, manual = 0;
      for (const g of groups.value) for (const c of g.certs) {
        if (!matchCert(g, c)) continue;
        if (isProblem(g, c)) attention++;
        if (isManual(c)) manual++;
      }
      return { attention: attention + live.value.filter(l => liveOnly(l) && liveMatch(l)).length, manual };
    });
    // A revealed card shows its hidden rows only while it is drawn at all
    // (a refresh can leave it with nothing that matches).
    const shownOpen = g => reveal.value.has(g.domain) && g.certs.some(x => pass(g, x));
    const hiddenProblems = computed(() => {
      let n = 0;
      for (const g of groups.value) for (const c of g.certs) if (isProblem(g, c) && !pass(g, c) && !shownOpen(g)) n++;
      return n + live.value.filter(l => liveOnly(l) && !livePass(l)).length;
    });
    const totalCount = computed(() => groups.value.reduce((s, g) => s + g.certs.length, 0));
    const shownCount = computed(() => groups.value.reduce((s, g) => s + g.certs.filter(c => pass(g, c)).length, 0));

    const date = t => t ? new Date(t).toLocaleDateString('zh-CN') : '—';
    const others = g => (g.names || []).filter(n => n !== g.domain).join('、');
    const cut = (list, n) => list.length > n ? list.slice(0, n).join('、') + ` 等 ${list.length} 个` : list.join('、');
    function uses(c) {
      const out = [];
      if (c.usedBy && c.usedBy.length) out.push('网站 ' + cut(c.usedBy, 4));
      if (c.edgeOne && c.edgeOne.length) out.push('EdgeOne ' + cut(c.edgeOne, 4));
      const served = (c.servedOn || []).filter(d => !(c.usedBy || []).includes(d) && !(c.edgeOne || []).includes(d));
      if (served.length) out.push('访问 ' + cut(served, 3) + ' 时看到的就是它');
      return out.join('；');
    }
    const copyText = p => p.where + (p.autoRenew ? '（自动续签）' : '');
    function action(g, c) {
      const panel = c.copies.find(p => p.source === '1panel' && p.canRenew);
      if (panel && c.inUse && (c.level === 'crit' || c.level === 'warn')) return ['让 AI 续签', `帮我立即续签 1Panel 里 ${g.domain} 的证书，并看看自动续签为什么没有成功`];
      if (panel && c.inUse && !c.autoRenew) return ['开启自动续签', `帮我开启 1Panel 里 ${g.domain} 证书的自动续签`];
      if (c.level === 'crit' || c.level === 'warn') return ['让 AI 处理', `${g.domain} 的证书${c.status}，帮我看看怎么处理`];
      return null;
    }
    const ask = text => emit('ask', text);
    // A free certificate from Tencent Cloud's SSL 证书: a checklist.
    const free = reactive({ open: false, domain: '', error: '', busy: false });
    const freePlan = ref(null);
    function openFree() { Object.assign(free, { open: true, domain: '', error: '', busy: false }); }
    async function submitFree() {
      free.busy = true; free.error = '';
      try {
        freePlan.value = await api('POST', '/api/certificates/free/plan', { domain: free.domain.trim() });
        free.open = false;
      } catch (e) { free.error = e.message; }
      finally { free.busy = false; }
    }
    function freeDone() { load(true); }
    return { data, loading, error, load, whenText, groups, live, noHttps, counts, date, others, uses, copyText, action, ask,
      q, show, sort, filtered, tally, hiddenProblems, attentionV, fineV, unusedV, unusedOpen, liveShown, noHttpsShown, shownCount, totalCount,
      toggleReveal, clearFilters, leftText, CERT_SHOWS, CERT_SORTS, icon: l => LEVEL_ICON[l] || 'info', free, freePlan, openFree, submitFree, freeDone };
  },
  template: `
  <div>
    <div class="page-head"><p>所有网站的 HTTPS 证书：EdgeOne、腾讯云 SSL 证书、各台服务器的 1Panel，以及实际访问时拿到的证书。</p></div>
    <div class="filter-row">
      <button @click="load(true)" :disabled="loading"><ui-icon name="refresh"></ui-icon>刷新</button>
      <button @click="ask('我想给网站申请 HTTPS 证书并开启自动续签，域名是：')"><ui-icon name="plus"></ui-icon>申请证书</button>
      <button v-if="configured" @click="openFree" title="向腾讯云 SSL 证书申请免费证书，用在腾讯云 CDN、负载均衡等产品上"><ui-icon name="lock"></ui-icon>腾讯云免费证书</button>
      <span class="small tertiary live-note" v-if="data"><template v-if="loading"><span class="spinner inline"></span>正在重新检查，下面是 {{ whenText(data.checkedAt) }} 的结果</template><template v-else>检查于 {{ whenText(data.checkedAt) }}</template></span>
      <span class="grow"></span>
      <button class="primary" @click="ask('检查一下我所有网站的 HTTPS 证书：有没有快到期、已经过期、没有自动续签或者申请失败的？有问题帮我处理。')"><ui-icon name="sparkles"></ui-icon>让 AI 检查</button>
    </div>
    <div class="notice" v-if="loading && !data"><span class="spinner"></span>正在读取证书，并逐个访问网站确认（可能要十几秒）……</div>
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
    <template v-if="data">
      <div class="tiles">
        <div class="tile"><div class="label"><ui-icon name="lock"></ui-icon>证书</div><div class="value">{{ counts.total }}</div><div class="sub">在用的证书</div></div>
        <div class="tile"><div class="label"><ui-icon name="refresh"></ui-icon>自动续签</div><div class="value">{{ counts.auto }}</div><div class="sub">由 EdgeOne 或 1Panel 自动续签</div></div>
        <div class="tile"><div class="label"><ui-icon name="clock"></ui-icon>30 天内到期</div><div class="value">{{ counts.soon }}</div><div class="sub">而且不会自动续签</div></div>
        <div class="tile"><div class="label"><ui-icon name="alert"></ui-icon>有问题</div><div class="value">{{ counts.bad }}</div><div class="sub">已过期、申请失败或访问异常</div></div>
      </div>

      <div class="stat-bar cert-bar" v-if="groups.length || live.length || noHttps.length">
        <span class="segmented" role="group" aria-label="显示">
          <button v-for="s in CERT_SHOWS" :key="s.id" :aria-pressed="show === s.id" :class="{ on: show === s.id }" @click="show = s.id">{{ s.text }}
            <span class="badge crit" v-if="s.id === 'attention' && tally.attention">{{ tally.attention }}</span>
            <span class="tertiary" v-if="s.id === 'manual'">{{ tally.manual }}</span></button>
        </span>
        <label class="field cert-search"><span>搜索</span>
          <input type="search" v-model="q" placeholder="域名或服务器名" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" @keydown.esc="q = ''"></label>
        <span class="grow"></span>
        <label class="field" title="需要处理的始终排在最上面"><span>排序</span>
          <select v-model="sort"><option v-for="s in CERT_SORTS" :key="s.id" :value="s.id">{{ s.text }}</option></select></label>
      </div>
      <!-- Its own line, so the bar does not rewrap while typing; the status
           stays mounted so screen readers hear each change. -->
      <div class="cert-result" :class="{ on: filtered }" v-if="groups.length || live.length || noHttps.length">
        <span class="small secondary" role="status">{{ filtered ? '显示 ' + shownCount + ' / ' + totalCount + ' 张证书' : '' }}<span class="sr-only" v-if="filtered && hiddenProblems">，还有 {{ hiddenProblems }} 个需要处理的问题被筛选隐藏了</span></span>
        <button class="link small" v-if="filtered" @click="clearFilters">清除筛选</button>
      </div>
      <div class="alert al-warn cert-hint" v-if="hiddenProblems">
        <ui-icon name="warn"></ui-icon><span class="grow">还有 {{ hiddenProblems }} 个需要处理的问题被筛选隐藏了</span>
        <button class="link small" @click="q = ''; show = 'attention'">查看</button>
      </div>

      <template v-for="sec in [{ title: '需要处理', list: attentionV }, { title: '证书', list: fineV }]" :key="sec.title">
        <template v-if="sec.list.length">
          <div class="group-title">{{ sec.title }}</div>
          <div class="cert-group" v-for="v in sec.list" :key="v.g.domain">
            <div class="cert-head">
              <ui-icon name="lock" class="lg"></ui-icon>
              <div class="grow"><div class="cert-domain">{{ v.g.domain }}</div><div class="small tertiary" v-if="others(v.g)">也包括 {{ others(v.g) }}</div></div>
              <span class="cert-st" :class="'st-' + v.g.level"><ui-icon :name="icon(v.g.level)"></ui-icon>{{ v.g.status }}</span>
            </div>
            <div class="cert-row" v-for="(c, i) in v.certs" :key="i" :class="{ muted: !c.inUse }">
              <div class="grow">
                <div class="cert-line"><b>{{ c.issuer || '证书' }}</b><span class="tag" :class="c.inUse ? 'on' : ''">{{ c.inUse ? '在用' : '没发现在用' }}</span></div>
                <div class="small secondary">到期 {{ date(c.notAfter) }}<template v-if="c.daysLeft != null">（{{ leftText(c.daysLeft) }}）</template> · {{ c.renew }}</div>
                <div class="small tertiary" v-if="uses(c)">用在 {{ uses(c) }}</div>
                <div class="small tertiary">存放在 {{ c.copies.map(copyText).join('、') }}</div>
                <div class="small st-crit" v-if="c.renewError">{{ c.renewError }}</div>
              </div>
              <div class="cert-side">
                <span class="cert-st small" :class="'st-' + c.level"><ui-icon :name="icon(c.level)"></ui-icon>{{ c.status }}</span>
                <button class="link small" v-if="action(v.g, c)" @click="ask(action(v.g, c)[1])">{{ action(v.g, c)[0] }}</button>
              </div>
            </div>
            <div class="cert-row cert-rest" v-if="v.hidden">
              <button class="link small" :aria-expanded="v.open" @click="toggleReveal(v.g.domain)">{{ v.open ? '收起不符合筛选的证书' : '另有 ' + v.hidden + ' 张证书不符合筛选，显示' }}</button>
            </div>
          </div>
        </template>
      </template>
      <div class="group" v-if="!groups.length && !loading"><div class="row small secondary">还没有找到证书。{{ configured ? '' : '在「设置 → 腾讯云」填好密钥后可以看到 EdgeOne 和腾讯云的证书；' }}配置了 1Panel 接口的服务器会显示 1Panel 里的证书。</div></div>
      <div class="group" v-if="groups.length && filtered && !attentionV.length && !fineV.length && !unusedV.length">
        <div class="row" v-if="q.trim()"><div class="grow">没有和「{{ q.trim() }}」有关的证书。</div><button class="link small" @click="clearFilters">清除筛选</button></div>
        <div class="row" v-else-if="show === 'attention'"><ui-icon name="check" class="st-ok"></ui-icon>
          <div class="grow"><div>没有需要处理的证书。</div><div class="small tertiary">已过期、快到期、续签或申请失败的证书，都会出现在这里。</div>
            <div class="small secondary" v-if="liveShown.length">下面「实际访问到的证书」里还有访问时有问题的网址。</div></div></div>
        <div class="row" v-else><div class="grow">在用的证书都会自动续签，不用手动处理。</div><button class="link small" @click="show = 'all'">显示全部</button></div>
      </div>

      <details class="cert-more" v-if="unusedV.length" :open="unusedOpen" @toggle="unusedOpen = $event.target.open">
        <summary><ui-icon name="chevron"></ui-icon>没发现在用的证书（{{ unusedV.length }} 个域名）</summary>
        <p class="small tertiary">没有网站、EdgeOne 域名在用，访问时也没看到。已经过期的可以在腾讯云或 1Panel 里删除；如果它们用在负载均衡、CDN 等别的地方，请忽略这个提示。</p>
        <div class="cert-group" v-for="v in unusedV" :key="v.g.domain">
          <div class="cert-head">
            <ui-icon name="lock" class="lg"></ui-icon>
            <div class="grow"><div class="cert-domain">{{ v.g.domain }}</div><div class="small tertiary" v-if="others(v.g)">也包括 {{ others(v.g) }}</div></div>
          </div>
          <div class="cert-row muted" v-for="(c, i) in v.certs" :key="i">
            <div class="grow">
              <div class="cert-line"><b>{{ c.issuer || '证书' }}</b></div>
              <div class="small secondary">到期 {{ date(c.notAfter) }} · 存放在 {{ c.copies.map(copyText).join('、') }}</div>
            </div>
            <div class="cert-side"><span class="cert-st small st-info"><ui-icon name="info"></ui-icon>{{ c.status }}</span></div>
          </div>
          <div class="cert-row cert-rest" v-if="v.hidden">
            <button class="link small" :aria-expanded="v.open" @click="toggleReveal(v.g.domain)">{{ v.open ? '收起不符合筛选的证书' : '另有 ' + v.hidden + ' 张证书不符合筛选，显示' }}</button>
          </div>
        </div>
      </details>

      <template v-if="noHttpsShown.length">
        <div class="group-title">没有开启 HTTPS 的 EdgeOne 域名</div>
        <div class="group">
          <div class="row" v-for="e in noHttpsShown" :key="e.domain">
            <div class="grow"><div>{{ e.domain }}</div><div class="small tertiary">访问只能用 http://</div></div>
            <button class="link small" @click="ask('帮 ' + e.domain + ' 开启 HTTPS（EdgeOne 免费证书，自动续签）')">开启 HTTPS</button>
          </div>
        </div>
      </template>

      <template v-if="liveShown.length">
        <div class="group-title">实际访问到的证书<span v-if="filtered && liveShown.length < live.length">（显示 {{ liveShown.length }} / {{ live.length }}）</span></div>
        <div class="group table-wrap">
          <table class="table cert-table">
            <thead><tr>
              <th scope="col" :aria-sort="sort === 'domain' ? 'ascending' : null"><button class="th-sort" :class="{ on: sort === 'domain' }" @click="sort = 'domain'" title="按域名排序">网址<ui-icon name="arrow-up"></ui-icon></button></th>
              <th scope="col">签发</th>
              <th scope="col" :aria-sort="sort === 'expiry' ? 'ascending' : null"><button class="th-sort" :class="{ on: sort === 'expiry' }" @click="sort = 'expiry'" title="按到期时间排序，最早到期的在前">到期<ui-icon name="arrow-up"></ui-icon></button></th>
              <th scope="col" :aria-sort="sort === 'urgent' ? 'ascending' : null"><button class="th-sort" :class="{ on: sort === 'urgent' }" @click="sort = 'urgent'" title="按紧急程度排序，最紧急的在前">状态<ui-icon name="arrow-up"></ui-icon></button></th>
            </tr></thead>
            <tbody>
              <tr v-for="l in liveShown" :key="l.domain">
                <td>https://{{ l.domain }}</td>
                <td class="small">{{ l.issuer || '—' }}</td>
                <td class="num">{{ date(l.notAfter) }}<div class="small tertiary" v-if="l.daysLeft != null">{{ leftText(l.daysLeft) }}</div></td>
                <td><span class="cert-st" :class="'st-' + l.level"><ui-icon :name="icon(l.level)"></ui-icon>{{ l.status }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="small tertiary" style="margin: -16px 4px 22px">从 Miao Panel 所在的机器直接访问每个网站得到的证书，和访问者看到的一致。</p>
      </template>
      <div class="notice" v-for="n in data.notes || []" :key="n"><ui-icon name="info"></ui-icon>没能读取：{{ n }}</div>
    </template>
  
    <!-- A free certificate from Tencent Cloud -->
    <div class="sheet-mask" v-if="free.open" @click.self="free.open = false">
      <div class="sheet" role="dialog" aria-label="申请腾讯云免费证书">
        <h2>申请腾讯云免费证书</h2>
        <p>TrustAsia 免费 DV 证书，有效期 3 个月，一次一个名字，不支持泛域名。域名的解析要在这个腾讯云账号的 DNSPod 里：验证记录自动添加，签发后自动删除，一般几分钟签发。
          签发后用在腾讯云 CDN、负载均衡等产品上；经过 EdgeOne 的网站和 1Panel 上的网站用它们自己的免费证书更省事，会自动续签。</p>
        <div class="group"><div class="row form"><span class="k">域名</span><span class="v"><input v-model="free.domain" placeholder="如 www.example.com" aria-label="域名" autocomplete="off" autocapitalize="off" spellcheck="false" @keydown.enter="submitFree"></span></div></div>
        <div class="notice" v-if="free.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ free.error }}</div>
        <div class="sheet-actions"><button @click="free.open = false">取消</button>
          <button class="primary" @click="submitFree" :disabled="free.busy || !free.domain.trim()">{{ free.busy ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>
    <div class="sheet-mask" v-if="freePlan" @click.self="freePlan = null">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ freePlan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效。</p>
        <plan-card :plan="freePlan" server-name="腾讯云" @done="freeDone"></plan-card>
        <div class="sheet-actions"><button @click="freePlan = null">关闭</button></div>
      </div>
    </div>
  </div>`,
};

// 解析: DNSPod records, with what EdgeOne does for each name. Changes are
// proposed as checklists, confirmed in a sheet, and can be undone.
const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA', 'SRV'];
const TTLS = [60, 120, 300, 600, 1800, 3600, 86400];
const ttlText = n => n <= 1 ? '自动' : n >= 86400 && n % 86400 === 0 ? `${n / 86400} 天` : n >= 3600 && n % 3600 === 0 ? `${n / 3600} 小时` : n >= 60 && n % 60 === 0 ? `${n / 60} 分钟` : `${n} 秒`;
const VALUE_HINT = {
  A: 'IPv4 地址，例如 1.2.3.4', AAAA: 'IPv6 地址，例如 2001:db8::1', CNAME: '另一个域名，例如 example.github.io',
  MX: '邮件服务器，例如 mxbiz1.qq.com', TXT: '文本，例如 v=spf1 include:spf.mail.qq.com ~all', NS: '域名服务器，例如 ns1.example.net',
  CAA: '例如 0 issue "letsencrypt.org"', SRV: '优先级 权重 端口 目标，例如 5 0 5060 sip.example.com',
};
const EO_AREAS = [{ id: 'mainland', text: '中国大陆（域名要已备案）' }, { id: 'overseas', text: '全球（不含中国大陆）' }, { id: 'global', text: '全球（含中国大陆，要备案）' }];
const canProxyType = t => ['A', 'AAAA', 'CNAME'].includes(t);
const dnsMemo = new Map();

const DnsPage = {
  // configured: Tencent Cloud's keys (DNSPod); aliyun: 阿里云's (云解析); cloudflare: Cloudflare API Token.
  props: { configured: Boolean, aliyun: Boolean, cloudflare: Boolean, active: Boolean, servers: { type: Array, default: () => [] } },
  emits: ['settings', 'audit'],
  setup(props) {
    const domains = ref([]);
    const eoListError = ref(''); // reading the sites for the domain list
    // Either call may fail to read EdgeOne; the records call says so too.
    const eoError = computed(() => eoListError.value || (data.value && data.value.eoError) || '');
    // The same domain can be in DNSPod, 阿里云 or Cloudflare: picked as provider:name.
    const pick = ref(pref('miao.dnsDomain', ''));
    const dkey = d => d.provider + ':' + d.name;
    const current = computed(() => domains.value.find(d => dkey(d) === pick.value) || domains.value.find(d => d.name === pick.value) || null);
    const domain = computed(() => current.value ? current.value.name : '');
    const provider = computed(() => (current.value && current.value.provider) || 'dnspod');
    const data = ref(null);
    const loading = ref(false);
    const error = ref('');
    const q = ref('');
    const typeFilter = ref('');
    const plan = ref(null);
    const planning = ref(false);
    const lines = ref([]);
    const formError = ref('');
    let seq = 0;
    watch(pick, v => { if (v) setPref('miao.dnsDomain', v); load(); });

    const domainsLoaded = ref(false);
    const anyCloud = computed(() => props.configured || props.aliyun || props.cloudflare);
    const multiCloud = computed(() => [props.configured, props.aliyun, props.cloudflare].filter(Boolean).length > 1);
    const providerNames = computed(() => {
      const names = [];
      if (props.configured) names.push('DNSPod');
      if (props.aliyun) names.push('阿里云云解析');
      if (props.cloudflare) names.push('Cloudflare');
      return names.join('、') || 'DNSPod';
    });
    const provTag = p => ({ cloudflare: 'Cloudflare', alidns: '阿里云', dnspod: 'DNSPod' }[p] || p);
    const listErrors = ref([]); // a provider whose domains could not be read
    const showDomains = r => {
      domains.value = r.domains || []; eoListError.value = r.eoError || '';
      listErrors.value = [
        r.dnspodError && 'DNSPod：' + r.dnspodError,
        r.aliError && '阿里云云解析：' + r.aliError,
        r.cfError && 'Cloudflare：' + r.cfError,
      ].filter(Boolean);
    };
    async function loadDomains(force) {
      if (!anyCloud.value) return;
      const savedPref = pref('miao.dnsDomain', '');
      if (savedPref && savedPref !== pick.value) pick.value = savedPref;
      try {
        const r = await pageGet('/api/dns/domains', { force: force === true, fresh: showDomains });
        showDomains(r);
        const want = current.value ? dkey(current.value) : (r.domains && r.domains.length) ? dkey(r.domains[0]) : '';
        if (want !== pick.value) pick.value = want; else load(force === true);
      } catch (e) { error.value = e.message; } finally { domainsLoaded.value = true; }
    }
    async function load(fresh) {
      const d = domain.value;
      if (!d) { data.value = null; return; }
      const n = ++seq, key = provider.value + ':' + d;
      const memo = dnsMemo.get(key);
      if (memo && !fresh) data.value = memo; else if (!memo) data.value = null;
      loading.value = true; error.value = '';
      const show = r => { dnsMemo.set(key, r); data.value = r; };
      try {
        const r = await pageGet('/api/dns/records?domain=' + encodeURIComponent(d) + '&provider=' + provider.value, {
          force: fresh === true, fresh: r => { if (n === seq) show(r); },
        });
        if (n !== seq) return;
        show(r);
      } catch (e) { if (n === seq) error.value = e.message; }
      finally { if (n === seq) loading.value = false; }
    }
    // Coming back to the page shows what it had at once, then refreshes.
    watch(() => props.active, v => {
      if (!v) return;
      const savedPref = pref('miao.dnsDomain', '');
      if (savedPref && savedPref !== pick.value && domains.value.some(d => dkey(d) === savedPref)) {
        pick.value = savedPref;
      } else {
        domains.value.length ? load() : loadDomains();
      }
    }, { immediate: true });
    watch(() => [props.configured, props.aliyun, props.cloudflare], () => { if (anyCloud.value) loadDomains(); });

    const zone = computed(() => data.value && data.value.edgeone);
    const cfBrief = computed(() => current.value && current.value.cloudflare);
    const eoUsable = computed(() => provider.value === 'dnspod' && !eoError.value && !(zone.value && (zone.value.type === 'full' || zone.value.paused)));
    const shown = computed(() => {
      if (!data.value) return [];
      const k = q.value.trim().toLowerCase();
      return data.value.records.filter(r => (!typeFilter.value || r.type === typeFilter.value) &&
        (!k || [r.name, r.full, r.value, r.remark || '', r.line].some(s => s.toLowerCase().includes(k))));
    });

    async function propose(body) {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/dns/plan', { domain: domain.value, provider: provider.value, ...body });
        editor.open = false; quick.open = false; originEdit.open = false;
        return true;
      } catch (e) {
        if (editor.open || quick.open || originEdit.open) formError.value = e.message; else notify(e.message, 'error');
        return false;
      } finally { planning.value = false; }
    }
    function planDone() { load(true); loadDomains(); }
    // Closed while it still runs: refresh the records once it has finished.
    async function closePlan() {
      const p = plan.value;
      plan.value = null;
      if (!p) return;
      for (let i = 0; i < 200; i++) {
        await new Promise(r => setTimeout(r, 3000));
        try {
          const now = await api('GET', `/api/plans/${p.id}`);
          if (now.status === 'running') continue;
          planDone();
        } catch { /* checked again next time the page loads */ }
        return;
      }
    }

    // Adding or changing one record.
    const editor = reactive({ open: false, id: 0, rid: '', sub: '', type: 'A', value: '', line: '默认', ttl: 600, mx: 10, remark: '', proxied: true });
    async function loadLines() {
      if (provider.value === 'cloudflare') { lines.value = ['默认']; return; }
      try { lines.value = await api('GET', '/api/dns/lines?domain=' + encodeURIComponent(domain.value) + '&provider=' + provider.value); }
      catch { lines.value = ['默认']; }
    }
    function openEditor(r) {
      formError.value = '';
      const defTtl = provider.value === 'cloudflare' ? 1 : 600;
      Object.assign(editor, r
        ? { open: true, id: r.id, rid: r.rid || '', sub: r.name, type: r.type, value: r.value, line: r.line || '默认', ttl: r.ttl || defTtl, mx: r.mx || 10, remark: r.remark || '', proxied: !!r.proxied }
        : { open: true, id: 0, rid: '', sub: '', type: 'A', value: '', line: '默认', ttl: defTtl, mx: 10, remark: '', proxied: provider.value === 'cloudflare' });
      loadLines();
    }
    const editorTTLs = computed(() => {
      const base = provider.value === 'cloudflare' ? [1, ...TTLS] : TTLS;
      return base.includes(editor.ttl) ? base : [...base, editor.ttl].sort((a, b) => a - b);
    });
    function submitEditor() {
      const body = { op: editor.id || editor.rid ? 'modify' : 'add', id: editor.id, rid: editor.rid, sub: editor.sub.trim() || '@', type: editor.type, value: editor.value.trim(),
        line: editor.line, ttl: editor.ttl, remark: editor.remark.trim() };
      if (editor.type === 'MX') body.mx = editor.mx;
      if (provider.value === 'cloudflare' && canProxyType(editor.type)) body.proxied = editor.proxied;
      propose(body);
    }

    // One click: a name to a server, an IP or a host, through EdgeOne or Cloudflare Orange Cloud if wanted.
    const quick = reactive({ open: false, sub: '', target: 'server', serverId: 0, value: '', edgeone: false, proxied: true, https: true, cert: '', protocol: 'HTTP', area: 'mainland' });
    // Certificates in Tencent Cloud's SSL 证书, to pick one instead of a free one.
    const certOptions = ref([]), certsLoading = ref(false), certsError = ref(''), certsLoaded = ref(false);
    async function loadCerts() {
      if (provider.value !== 'dnspod' || certsLoading.value || certsLoaded.value) return;
      certsLoading.value = true; certsError.value = '';
      try { certOptions.value = await api('GET', '/api/certificates/tencent'); certsLoaded.value = true; }
      catch (e) { certsError.value = e.message; }
      finally { certsLoading.value = false; }
    }
    const originEdit = reactive({ open: false, sub: '', protocol: 'HTTPS' });
    function openOrigin(r) { formError.value = ''; Object.assign(originEdit, { open: true, sub: r.name, protocol: 'HTTPS' }); }
    function submitOrigin() { propose({ op: 'eo_origin', sub: originEdit.sub, protocol: originEdit.protocol }); }
    function openQuick(pre) {
      formError.value = '';
      const s = props.servers[0];
      Object.assign(quick, { open: true, sub: '', target: s ? 'server' : 'ip', serverId: s ? s.id : 0, value: '',
        edgeone: !!(provider.value === 'dnspod' && zone.value && zone.value.type === 'partial' && eoUsable.value),
        proxied: provider.value === 'cloudflare',
        https: true, cert: '', protocol: 'HTTP', area: 'mainland' }, pre || {});
      loadCerts();
    }
    function submitQuick() {
      const body = { op: 'quick', sub: quick.sub.trim() || '@', target: quick.target, serverId: quick.serverId, value: quick.value.trim(),
        edgeone: provider.value === 'dnspod' ? quick.edgeone : false, https: quick.https, cert: quick.edgeone && quick.https ? quick.cert : '', protocol: quick.protocol, area: quick.area };
      if (provider.value === 'cloudflare') body.proxied = quick.proxied;
      propose(body);
    }
    // An error is about what was sent; editing the form clears it.
    watch(() => JSON.stringify([editor, quick, originEdit]), () => { if (!planning.value) formError.value = ''; });
    const quickName = computed(() => ((quick.sub.trim() || '@') === '@' ? '' : quick.sub.trim() + '.') + domain.value);
    // Only the certificates that can serve this name, newest first.
    const certChoices = computed(() => certOptions.value.filter(c => c.usable && certCovers(c.names, quickName.value)));
    const certPicked = computed(() => certOptions.value.find(c => c.id === quick.cert) || null);
    const certNotListed = computed(() => !!(quick.cert && certPicked.value && !certChoices.value.some(c => c.id === quick.cert)));
    const certWrongName = computed(() => !!(quick.cert && certPicked.value && !certCovers(certPicked.value.names, quickName.value)));
    const certLabel = c => `${c.alias ? c.alias + ' · ' : ''}${c.names.join('、')}（${c.expires ? c.expires + ' 到期' : c.status}${c.autoRenew ? '，腾讯云托管续期' : ''}）`;

    const del = r => propose({ op: 'delete', id: r.id, rid: r.rid });
    const toggle = r => propose({ op: 'status', id: r.id, rid: r.rid, status: r.enabled ? 'disable' : 'enable' });
    const toggleProxy = r => propose({ op: 'proxy', rid: r.rid, sub: r.name, proxied: !r.proxied });
    const eoPoint = sub => propose({ op: 'eo_point', sub });
    const eoOff = r => propose({ op: 'eo_off', id: r.id });
    const eoOn = r => openQuick({ sub: r.name, target: r.type === 'CNAME' ? 'host' : 'ip', value: r.value, edgeone: true });
    const canEO = r => provider.value === 'dnspod' && r.enabled && !r.edgeone && !r.system && ['A', 'AAAA', 'CNAME'].includes(r.type) && zone.value && zone.value.type === 'partial' && eoUsable.value && !/\.eo\.dnse|\.edgeone\.app/.test(r.value);
    const planServerName = computed(() => provider.value === 'cloudflare' ? 'Cloudflare' : provider.value === 'alidns' ? '阿里云' : '腾讯云');

    return { RECORD_TYPES, EO_AREAS, VALUE_HINT, canProxyType, cfSslMeta, domains, domainsLoaded, loadDomains, eoError, domain, data, loading, error, q, typeFilter, plan, planning, lines, formError,
      current, zone, cfBrief, eoUsable, shown, load, planDone, closePlan, editor, openEditor, editorTTLs, submitEditor, quick, openQuick, submitQuick, quickName, originEdit, openOrigin, submitOrigin,
      certChoices, certPicked, certNotListed, certWrongName, certLabel, certsLoading, certsError,
      del, toggle, toggleProxy, eoPoint, eoOff, eoOn, canEO, ttlText, planServerName, anyCloud, multiCloud, providerNames, provTag, listErrors, provider, pick, dkey };
  },
  template: `
  <div>
    <div class="group" v-if="!anyCloud">
      <div class="row"><ui-icon name="info" class="lg" style="color: var(--accent)"></ui-icon><div class="grow">域名解析支持腾讯云 DNSPod、阿里云云解析与 Cloudflare DNS，需要先在设置里填写对应的密钥或 API Token。</div><button @click="$emit('settings')">去设置</button></div>
    </div>
    <template v-else>
      <div class="page-head"><p>{{ providerNames }}里的域名解析。每次修改都会先生成一份清单，确认后才执行，执行后可以一键撤销<template v-if="configured">；经过 EdgeOne 的网站会标出来</template><template v-if="cloudflare">；Cloudflare 橙云/灰云代理可在此一键切换</template>。</p></div>
      <div class="stat-bar dns-bar">
        <label class="field"><span>域名</span>
          <select v-model="pick" aria-label="域名" :disabled="!domains.length"><option v-for="d in domains" :key="dkey(d)" :value="dkey(d)">{{ d.name }}{{ multiCloud ? '（' + provTag(d.provider) + '）' : '' }}</option></select></label>
        <label class="field dns-search"><span>搜索</span>
          <input type="search" v-model="q" placeholder="主机记录、记录值或备注" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" @keydown.esc="q = ''"></label>
        <label class="field"><span>类型</span>
          <select v-model="typeFilter" aria-label="记录类型"><option value="">全部</option><option v-for="t in RECORD_TYPES" :key="t" :value="t">{{ t }}</option></select></label>
        <span class="grow"></span>
        <fresh-note :data="data"></fresh-note>
        <button class="plain icon-only" @click="loadDomains(true)" :disabled="loading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button>
        <button @click="openEditor()" :disabled="!domain"><ui-icon name="plus"></ui-icon>添加记录</button>
        <button class="primary" @click="openQuick()" :disabled="!domain"><ui-icon name="bolt"></ui-icon>一键解析</button>
      </div>

      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="notice" v-for="e in listErrors" :key="e"><ui-icon name="warn" class="st-warn"></ui-icon>{{ e }}</div>
      <div class="group" v-if="domainsLoaded && !domains.length && !error && !loading"><div class="row secondary">{{ providerNames }}里还没有域名。</div></div>
      <div class="notice" v-if="!domainsLoaded && !error"><span class="spinner"></span>正在读取域名……</div>
      <div class="notice" v-if="loading && !data"><span class="spinner"></span>正在读取解析记录……</div>

      <div class="alerts dns-alerts" v-if="data">
        <div class="alert al-crit" v-if="current && !current.dnsOk && provider === 'dnspod'"><ui-icon name="alert"></ui-icon>
          <span class="grow">{{ domain }} 的 DNS 服务器不是 DNSPod，这里的解析不会生效。到域名注册商那里，把 DNS 服务器改成 DNSPod 的地址。</span></div>
        <div class="alert al-warn" v-if="current && !current.dnsOk && provider === 'cloudflare'"><ui-icon name="warn"></ui-icon>
          <span class="grow">{{ domain }} 在 Cloudflare 尚未激活（当前状态：{{ (cfBrief && cfBrief.status) || 'pending' }}），请确认域名 NS 已指向 Cloudflare。</span></div>
        <div class="alert al-warn" v-if="current && current.status && current.status !== 'ENABLE'"><ui-icon name="warn"></ui-icon>
          <span class="grow">{{ domain }} 当前处于暂停状态（{{ current.status }}），边缘代理或解析可能未生效。</span></div>
        <div class="alert al-info" v-if="zone && zone.type === 'full'"><ui-icon name="info"></ui-icon>
          <span class="grow">{{ domain }} 用 NS 方式接入了 EdgeOne，线上生效的解析在 EdgeOne 里管理，这里的 DNSPod 记录不起作用。</span></div>
        <div class="alert al-warn" v-for="p in data.pending" :key="p.name"><ui-icon name="warn"></ui-icon>
          <span class="grow">EdgeOne 里有加速域名 <b>{{ p.name }}</b>（回源到 {{ p.origin }}），但解析还没指过去，访客没有经过 EdgeOne<template v-if="p.current">；现在解析到 {{ p.current }}</template>。</span>
          <button class="link small" @click="eoPoint(p.sub)" :disabled="planning">解析到 EdgeOne</button></div>
        <div class="alert al-info" v-if="eoError && provider === 'dnspod'"><ui-icon name="info"></ui-icon>
          <span class="grow">读不到 EdgeOne 的信息（{{ eoError }}），经过 EdgeOne 的网站不会标出来。</span></div>
      </div>

      <div class="group dns-group" v-if="data">
        <div class="dns-sum small secondary">
          <span>{{ data.records.length }} 条记录<template v-if="shown.length !== data.records.length">，显示 {{ shown.length }} 条</template></span>
          <template v-if="provider === 'cloudflare'">
            <span><span class="cf-cloud-dot orange"></span>Cloudflare DNS</span>
            <span v-if="cfBrief && cfBrief.ssl" class="cf-ssl-badge" :class="'cf-ssl-' + cfSslMeta(cfBrief.ssl).cls" @click="$emit('audit')" title="打开 Cloudflare 站点管理切换 SSL 模式或清理缓存">
              <ui-icon name="lock"></ui-icon>SSL: {{ cfSslMeta(cfBrief.ssl).badge }}
            </span>
            <button class="link small" @click="$emit('audit')">SSL 模式 / 清缓存 ›</button>
          </template>
          <span v-else-if="zone && zone.type === 'partial'"><ui-icon name="cloud"></ui-icon>已接入 EdgeOne（CNAME 方式）</span>
          <span v-else-if="!zone && !eoError && provider === 'dnspod'">没有接入 EdgeOne</span>
          <span v-if="provider === 'alidns'">阿里云云解析</span>
          <span v-if="loading"><span class="spinner inline"></span>正在更新</span>
        </div>
        <div class="table-wrap">
          <table class="table dns-table">
            <thead><tr><th>主机记录</th><th>类型</th><th>{{ provider === 'cloudflare' ? '代理' : '线路' }}</th><th>记录值</th><th>TTL</th><th>状态</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
            <tbody>
              <tr v-for="r in shown" :key="r.rid || r.id" :class="{ off: !r.enabled }">
                <td class="c-name"><div class="dns-name">{{ r.name }}</div><div class="small tertiary">{{ r.full }}</div></td>
                <td class="c-type"><span class="tag">{{ r.type }}</span></td>
                <td class="c-line nowrap">
                  <template v-if="provider === 'cloudflare'">
                    <span v-if="r.proxied" class="cf-cloud-pill orange"><span class="cf-cloud-dot orange"></span>橙云代理</span>
                    <span v-else-if="r.proxiable" class="cf-cloud-pill grey"><span class="cf-cloud-dot grey"></span>灰云直连</span>
                    <span v-else class="tertiary small">仅解析</span>
                  </template>
                  <template v-else>{{ r.line }}</template>
                </td>
                <td class="c-value dns-value"><span class="mono">{{ r.value }}</span><div class="small tertiary" v-if="r.type === 'MX'">优先级 {{ r.mx }}</div>
                  <div class="small tertiary" v-if="r.weight != null">权重 {{ r.weight }}</div><div class="small tertiary" v-if="r.remark">{{ r.remark }}</div></td>
                <td class="c-ttl nowrap">{{ r.proxied ? '自动' : ttlText(r.ttl) }}</td>
                <td class="c-state dns-state">
                  <span class="tag warn" v-if="!r.enabled">已暂停</span>
                  <span class="tag" v-if="r.system">DNSPod 自带</span>
                  <template v-if="provider === 'cloudflare'">
                    <span class="small secondary" v-if="r.proxied">隐藏源站 IP · CDN/WAF</span>
                    <span class="small tertiary" v-else-if="r.proxiable">直接暴露记录值</span>
                    <span class="tertiary" v-else>—</span>
                  </template>
                  <template v-else-if="r.edgeone">
                    <template v-if="r.edgeone.points"><span class="tag on">经过 EdgeOne</span><div class="small tertiary">回源到 {{ r.edgeone.origin }}<template v-if="r.edgeone.https === 'eofreecert'"> · 免费证书</template><template v-else-if="r.edgeone.https === 'sslcert'"> · 腾讯云证书</template></div></template>
                    <template v-else><span class="tag warn">没走 EdgeOne</span><div class="small tertiary">{{ r.line === '默认' ? 'EdgeOne 里有这个域名，解析没指过去' : '这条线路的访客不经过 EdgeOne' }}</div></template>
                  </template>
                  <span class="tertiary" v-else-if="r.enabled && !r.system">—</span>
                </td>
                <td class="c-ops dns-ops">
                  <template v-if="!r.system">
                    <button class="link small" @click="openEditor(r)" :aria-label="'修改 ' + r.full + ' 的 ' + r.type + ' 记录'">修改</button>
                    <button class="link small" v-if="provider === 'cloudflare' && r.proxiable" @click="toggleProxy(r)" :disabled="planning">{{ r.proxied ? '改灰云直连' : '开橙云代理' }}</button>
                    <button class="link small" v-if="provider !== 'cloudflare'" @click="toggle(r)" :disabled="planning" :aria-label="(r.enabled ? '暂停 ' : '启用 ') + r.full + ' 的 ' + r.type + ' 记录'">{{ r.enabled ? '暂停' : '启用' }}</button>
                    <button class="link small danger" @click="del(r)" :disabled="planning" :aria-label="'删除 ' + r.full + ' 的 ' + r.type + ' 记录'">删除</button>
                    <button class="link small" v-if="r.edgeone && r.edgeone.points" @click="eoOff(r)" :disabled="planning">不走 EdgeOne</button>
                    <button class="link small" v-if="r.edgeone && r.edgeone.points" @click="openOrigin(r)">回源设置</button>
                    <button class="link small" v-else-if="r.edgeone && r.line === '默认'" @click="eoPoint(r.name)" :disabled="planning">解析到 EdgeOne</button>
                    <button class="link small" v-else-if="canEO(r)" @click="eoOn(r)">开启 EdgeOne</button>
                  </template>
                </td>
              </tr>
              <tr v-if="!shown.length"><td colspan="7" class="secondary">{{ data.records.length ? '没有符合条件的记录' : '还没有解析记录，点「一键解析」或「添加记录」开始' }}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <div class="sheet-mask" v-if="originEdit.open" @click.self="originEdit.open = false">
      <div class="sheet" role="dialog" aria-label="EdgeOne 回源设置">
        <h2>回源设置 · {{ originEdit.sub === '@' ? domain : originEdit.sub + '.' + domain }}</h2>
        <p>如果出现 525，先检查源站证书和 HTTPS 端口。临时改用 HTTP 回源会取消 EdgeOne 到源站的加密，修好证书后建议改回 HTTPS。</p>
        <div class="group"><div class="row form"><span class="k">回源协议</span><span class="v"><select v-model="originEdit.protocol" aria-label="回源协议"><option value="HTTPS">HTTPS</option><option value="HTTP">HTTP</option></select><span class="small secondary block">源站地址保持当前配置；执行前会重新读取确认。</span></span></div></div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="originEdit.open = false">取消</button><button class="primary" @click="submitOrigin" :disabled="planning">生成清单</button></div>
      </div>
    </div>

    <!-- One click -->
    <div class="sheet-mask" v-if="quick.open" @click.self="quick.open = false">
      <div class="sheet" role="dialog" aria-label="一键解析">
        <h2>一键解析</h2>
        <p>填好名字和要指向的地方，会生成一份清单：确认后执行，每一步都能撤销。</p>
        <div class="group">
          <div class="row form"><span class="k">名字</span><span class="v dns-sub"><input v-model="quick.sub" placeholder="www；主域名本身填 @" aria-label="主机记录" autocapitalize="off" spellcheck="false"><span class="secondary">.{{ domain }}</span></span></div>
          <div class="row form"><span class="k">指向</span><span class="v"><span class="segmented">
            <button :class="{on: quick.target === 'server'}" @click="quick.target = 'server'" :disabled="!servers.length">我的服务器</button>
            <button :class="{on: quick.target === 'ip'}" @click="quick.target = 'ip'">IP 地址</button>
            <button :class="{on: quick.target === 'host'}" @click="quick.target = 'host'">另一个域名</button></span></span></div>
          <div class="row form" v-if="quick.target === 'server'"><span class="k">服务器</span><span class="v">
            <select v-model.number="quick.serverId" aria-label="服务器"><option v-for="s in servers" :key="s.id" :value="s.id">{{ s.name }} · {{ s.host }}</option></select></span></div>
          <div class="row form" v-else><span class="k">{{ quick.target === 'ip' ? 'IP 地址' : '域名' }}</span><span class="v">
            <input v-model="quick.value" :placeholder="quick.target === 'ip' ? '例如 1.2.3.4' : '例如 example.github.io'" :aria-label="quick.target === 'ip' ? 'IP 地址' : '域名'" autocapitalize="off" spellcheck="false"></span></div>
        </div>
        <div class="group" v-if="provider === 'cloudflare'">
          <label class="row form dns-check"><input type="checkbox" v-model="quick.proxied">
            <span class="grow"><b><span class="cf-cloud-dot orange"></span>开启 Cloudflare 橙云代理（推荐）</b><span class="small secondary block">访客先访问 Cloudflare 边缘节点：隐藏真实源站 IP、启用全球 CDN 缓存与 WAF 防护；不勾选则为灰云仅 DNS 解析。</span></span></label>
        </div>
        <div class="group" v-if="provider === 'dnspod'">
          <label class="row form dns-check"><input type="checkbox" v-model="quick.edgeone" :disabled="!eoUsable">
            <span class="grow"><b>经过 EdgeOne</b><span class="small secondary block">访客先到 EdgeOne 节点：加速、防护、隐藏服务器 IP，还能用免费 HTTPS 证书。{{ !eoUsable ? (zone && zone.type === 'full' ? '这个域名用 NS 方式接入 EdgeOne，请在 EdgeOne 里管理解析。' : '现在读不到 EdgeOne。') : '' }}</span></span></label>
          <template v-if="quick.edgeone">
            <div class="row form" v-if="!zone"><span class="k">加速区域</span><span class="v">
              <select v-model="quick.area" aria-label="加速区域"><option v-for="a in EO_AREAS" :key="a.id" :value="a.id">{{ a.text }}</option></select>
              <span class="small secondary block">{{ domain }} 还没有接入 EdgeOne，会先接入（CNAME 方式，用账号里还能绑定站点的套餐）。</span></span></div>
            <div class="row form"><span class="k">回源协议</span><span class="v"><span class="segmented">
              <button :class="{on: quick.protocol === 'HTTP'}" @click="quick.protocol = 'HTTP'">HTTP</button>
              <button :class="{on: quick.protocol === 'HTTPS'}" @click="quick.protocol = 'HTTPS'">HTTPS</button></span>
              <span class="small secondary block">服务器上这个网站没有证书就选 HTTP。</span></span></div>
            <label class="row form dns-check"><input type="checkbox" v-model="quick.https"><span class="grow">开启 HTTPS<span class="small secondary block">可以申请 EdgeOne 免费证书，也可以选一张已经托管在腾讯云 SSL 证书里的证书。</span></span></label>
            <div class="row form" v-if="quick.https"><span class="k">证书</span><span class="v">
              <select v-model="quick.cert" aria-label="HTTPS 证书">
                <option value="">申请 EdgeOne 免费证书（自动续签）</option>
                <option v-for="c in certChoices" :key="c.id" :value="c.id">{{ certLabel(c) }}</option>
                <option v-if="certNotListed" :value="quick.cert">{{ certLabel(certPicked) }}（不包含 {{ quickName }}）</option>
              </select>
              <span class="small secondary block" v-if="!quick.cert">自动续签；要等解析生效后才申请得下来。</span>
              <span class="small secondary block" v-else-if="certPicked">用腾讯云 SSL 证书里已有的证书，不会申请新证书；{{ certPicked.autoRenew ? '腾讯云托管会续期' : '到期前要自己续签或换一张' }}{{ certPicked.expires ? '，' + certPicked.expires + ' 到期' : '' }}。</span>
              <span class="small secondary block" v-if="certsLoading"><span class="spinner inline"></span>正在读腾讯云 SSL 证书……</span>
              <span class="small secondary block" v-else-if="certsError">读不到腾讯云 SSL 证书：{{ certsError }}。仍然可以申请 EdgeOne 免费证书。</span>
              <span class="small secondary block" v-else-if="!certChoices.length && !quick.cert">腾讯云 SSL 证书里没有包含 {{ quickName }} 的可用证书；可以在「证书」页申请一张，或者用上面的免费证书。</span>
              <span class="small warn block" v-if="certWrongName">选中的证书不包含 {{ quickName }}，请重新选一张。</span>
            </span></div>
          </template>
        </div>
        <div class="dns-preview small secondary">{{ quickName }} → {{ quick.target === 'server' ? ((servers.find(s => s.id === quick.serverId) || {}).host || '') : (quick.value || '…') }}{{ provider === 'cloudflare' && quick.proxied ? '（Cloudflare 橙云代理）' : quick.edgeone ? '（经过 EdgeOne）' : '' }}</div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="quick.open = false">取消</button>
          <button class="primary" @click="submitQuick" :disabled="planning || certWrongName || (quick.target !== 'server' && !quick.value.trim())">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- One record -->
    <div class="sheet-mask" v-if="editor.open" @click.self="editor.open = false">
      <div class="sheet" role="dialog" :aria-label="editor.id || editor.rid ? '修改记录' : '添加记录'">
        <h2>{{ editor.id || editor.rid ? '修改记录' : '添加记录' }}</h2>
        <p>确认清单后才会生效，可以一键撤销。</p>
        <div class="group">
          <div class="row form"><span class="k">主机记录</span><span class="v dns-sub"><input v-model="editor.sub" placeholder="www；主域名本身填 @；泛解析填 *" aria-label="主机记录" autocapitalize="off" spellcheck="false"><span class="secondary">.{{ domain }}</span></span></div>
          <div class="row form"><span class="k">类型</span><span class="v"><select v-model="editor.type" aria-label="记录类型"><option v-for="t in RECORD_TYPES" :key="t" :value="t">{{ t }}</option></select></span></div>
          <div class="row form" v-if="provider !== 'cloudflare'"><span class="k">线路</span><span class="v"><select v-model="editor.line" aria-label="线路">
            <option v-for="l in (lines.includes(editor.line) ? lines : [editor.line, ...lines])" :key="l" :value="l">{{ l }}</option></select></span></div>
          <div class="row form"><span class="k">记录值</span><span class="v"><input v-model="editor.value" :placeholder="VALUE_HINT[editor.type]" aria-label="记录值" autocapitalize="off" spellcheck="false"></span></div>
          <div class="row form" v-if="editor.type === 'MX'"><span class="k">MX 优先级</span><span class="v"><input type="number" min="1" max="65535" v-model.number="editor.mx" aria-label="MX 优先级"><span class="small secondary block">数字越小越优先</span></span></div>
          <label class="row form dns-check" v-if="provider === 'cloudflare' && canProxyType(editor.type)"><input type="checkbox" v-model="editor.proxied">
            <span class="grow"><b><span class="cf-cloud-dot orange"></span>开启 Cloudflare 橙云代理</b><span class="small secondary block">隐藏真实源站 IP 并启用 Cloudflare CDN 与 WAF；关闭则为灰云仅 DNS 解析。</span></span></label>
          <div class="row form" v-if="!(provider === 'cloudflare' && canProxyType(editor.type) && editor.proxied)"><span class="k">TTL</span><span class="v"><select v-model.number="editor.ttl" aria-label="TTL"><option v-for="t in editorTTLs" :key="t" :value="t">{{ ttlText(t) }}</option></select>
            <span class="small secondary block" v-if="provider === 'dnspod'">DNSPod 免费版最小 10 分钟</span></span></div>
          <div class="row form"><span class="k">备注</span><span class="v"><input v-model="editor.remark" placeholder="可不填" aria-label="备注"></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="editor.open = false">取消</button>
          <button class="primary" @click="submitEditor" :disabled="planning || !editor.value.trim()">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效；执行后可以在这里或「建议」页撤销。</p>
        <plan-card :plan="plan" :server-name="planServerName" @done="planDone"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};

// ⌘K / Ctrl+K: search servers, sites and pages, or type what to do
// ("终端 blog", "新建网站"); anything else goes to the AI.
const PALETTE_PAGES = [
  { tab: 'home', label: '总览', icon: 'home', keys: 'home overview zonglan' },
  { tab: 'chat', label: 'AI 助手', icon: 'sparkles', keys: 'ai chat' },
  { tab: 'inbox', label: '待处理', icon: 'inbox', keys: 'inbox todo 建议 通知 清单 plans notices' },
  { tab: 'monitor', label: '监控', icon: 'pulse', keys: 'monitor uptime 监控 可用性 宕机 打不开 告警 云监控 cpu 内存 磁盘' },
  { tab: 'sites', label: '网站管理', icon: 'window', keys: 'sites website 网站 1panel 宝塔 bt 迁移 切流 nginx https 反向代理 证书' },
  { stats: ['logs', 'overview'], label: '访问统计', icon: 'chart', keys: 'stats visits pv uv 统计 流量' },
  { stats: ['logs', 'security'], label: '安全', icon: 'shield', keys: 'security 封禁 ip 攻击' },
  { tab: 'certs', label: '证书', icon: 'lock', keys: 'certs ssl https 证书 续签' },
  { tab: 'audit', label: '跨云体检', icon: 'shield-check', keys: 'audit cloudflare cf 跨云 体检 巡检 ssl flexible strict 522 525 526 死循环 灰云 橙云 realip 源站泄露' },
  { tab: 'cloud', label: '云服务器', icon: 'cloud', keys: 'cloud lighthouse cvm ecs aliyun 阿里云 腾讯云 轻量 云服务器 实例 防火墙 安全组 快照 开机 关机 重启 到期 续费 自动续费 余额 欠费 充值 域名到期' },
  { stats: ['eo'], label: 'EdgeOne', icon: 'bolt', keys: 'edgeone eo cdn 缓存 cache' },
  { stats: ['baize'], label: 'Baize 分析', icon: 'chart', keys: 'baize 网站分析 访客 追踪' },
  { tab: 'cdn', label: 'CDN', icon: 'layers', keys: 'cdn 加速 缓存 刷新 预热 purge prefetch 腾讯云 阿里云 cloudflare https 证书' },
  { tab: 'dns', label: '解析', icon: 'globe', keys: 'dns dnspod alidns cloudflare 解析 域名 橙云 灰云' },
  { tab: 'storage', label: '存储', icon: 'bucket', keys: 'cos storage bucket 存储桶' },
  { tab: 'terminal', label: '终端', icon: 'prompt', keys: 'terminal ssh shell 终端' },
  { tab: 'files', label: '文件', icon: 'folder', keys: 'files sftp 文件' },
  { tab: 'logs', label: '记录', icon: 'history', keys: 'logs history 日志 记录 撤销' },
  { tab: 'settings', label: '设置', icon: 'gear', keys: 'settings 设置 api key 模型' },
];
const CommandPalette = {
  props: { open: Boolean, servers: { type: Array, default: () => [] } },
  emits: ['close', 'go', 'stats', 'server', 'terminal', 'files', 'site', 'ask', 'add', 'newsite'],
  setup(props, { emit }) {
    const q = ref(''), pick = ref(0), input = ref(null), sites = ref([]);
    let loaded = 0;
    watch(() => props.open, v => {
      if (!v) return;
      q.value = ''; pick.value = 0;
      nextTick(() => input.value && input.value.focus());
      if (Date.now() - loaded > 60000) {
        loaded = Date.now();
        api('GET', '/api/websites').then(r => { sites.value = r.servers.flatMap(s => s.sites.map(x => ({ ...x, serverId: s.id, serverName: s.name }))); }).catch(() => {});
      }
    });
    const norm = s => String(s || '').toLowerCase();
    const items = computed(() => {
      const raw = q.value.trim(), k = norm(raw);
      const words = k.split(/\s+/).filter(Boolean);
      const has = (...fields) => words.every(w => fields.some(f => norm(f).includes(w)));
      const out = [];
      // "终端 blog", "文件 blog": a tool on a server.
      const tool = words[0] === '终端' || words[0] === 'ssh' ? 'terminal' : words[0] === '文件' ? 'files' : '';
      const rest = tool ? words.slice(1) : words;
      for (const s of props.servers) {
        const hit = rest.every(w => norm(s.name).includes(w) || norm(s.host).includes(w));
        if (tool && hit) out.push({ kind: tool, id: s.id, icon: tool === 'terminal' ? 'prompt' : 'folder', label: `${tool === 'terminal' ? '打开终端' : '管理文件'}：${s.name}`, note: s.host });
        else if (!tool && (!k || has(s.name, s.host, '服务器 server'))) out.push({ kind: 'server', id: s.id, icon: 'server', label: s.name, note: '服务器 · ' + s.host });
      }
      if (!tool) {
        for (const x of sites.value) if (k && has(x.domain, x.remark, x.serverName, '网站 site')) out.push({ kind: 'site', id: x.id, serverId: x.serverId, icon: 'window', label: x.domain, note: '网站 · ' + x.serverName });
        for (const p of PALETTE_PAGES) if (!k || has(p.label, p.keys)) out.push({ kind: 'page', page: p, icon: p.icon, label: p.label, note: '页面' });
        if (!k || has('新建网站 new site 建站')) out.push({ kind: 'newsite', icon: 'plus', label: '新建网站', note: '1Panel' });
        if (!k || has('添加服务器 add server')) out.push({ kind: 'add', icon: 'plus', label: '添加服务器', note: '' });
        if (raw) out.push({ kind: 'ask', icon: 'sparkles', label: '问 AI：' + raw, note: 'Enter', text: raw });
      }
      return out.slice(0, 40);
    });
    watch(items, () => { pick.value = 0; });
    function run(it) {
      if (!it) return;
      emit('close');
      if (it.kind === 'server') emit('server', it.id);
      else if (it.kind === 'terminal') emit('terminal', it.id);
      else if (it.kind === 'files') emit('files', it.id);
      else if (it.kind === 'site') emit('site', it.serverId, it.id);
      else if (it.kind === 'page') it.page.stats ? emit('stats', ...it.page.stats) : emit('go', it.page.tab);
      else if (it.kind === 'ask') emit('ask', it.text);
      else if (it.kind === 'add') emit('add');
      else if (it.kind === 'newsite') emit('newsite');
    }
    function key(e) {
      const n = items.value.length;
      if (e.key === 'ArrowDown') { e.preventDefault(); pick.value = (pick.value + 1) % Math.max(n, 1); scroll(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); pick.value = (pick.value - 1 + n) % Math.max(n, 1); scroll(); }
      else if (e.key === 'Enter') { e.preventDefault(); run(items.value[pick.value]); }
      else if (e.key === 'Escape') { e.preventDefault(); emit('close'); }
    }
    const list = ref(null);
    function scroll() { nextTick(() => { const el = list.value && list.value.querySelector('.pal-item.on'); if (el) el.scrollIntoView({ block: 'nearest' }); }); }
    return { q, pick, input, items, run, key, list };
  },
  template: `
  <div class="sheet-mask pal-mask" v-if="open" @click.self="$emit('close')">
    <div class="palette" role="dialog" aria-label="搜索和跳转">
      <div class="pal-input"><ui-icon name="search"></ui-icon>
        <input ref="input" v-model="q" @keydown="key" placeholder="搜服务器、网站、页面，或者输入「终端 blog」" aria-label="搜索" autocomplete="off" autocapitalize="off" spellcheck="false">
        <kbd>Esc</kbd></div>
      <div class="pal-list" ref="list" role="listbox">
        <button v-for="(it, i) in items" :key="it.kind + (it.id || it.label)" class="pal-item" :class="{ on: i === pick }" role="option" :aria-selected="i === pick"
          @click="run(it)" @mousemove="pick = i">
          <ui-icon :name="it.icon"></ui-icon><span class="grow">{{ it.label }}</span><span class="small tertiary">{{ it.note }}</span></button>
        <div class="pal-empty small secondary" v-if="!items.length">没有找到</div>
      </div>
      <div class="pal-foot small tertiary"><span>↑ ↓ 选择</span><span>Enter 打开</span><span>找不到的话，直接说想做什么，交给 AI</span></div>
    </div>
  </div>`,
};

// 总览: servers, sites, certificates and security at a glance, what needs
// the user, and what changed lately. Built from what Miao Panel already
// knows, so it opens at once.
const HOME_ASKS = ['今天的访问量怎么样？', '有没有人在扫描我的网站？', '哪台服务器最需要处理？'];
const TODO_ICON = { crit: 'alert', warn: 'warn', plan: 'sparkles', info: 'info' };
const levelDot = l => ({ ok: 'good', warn: 'warn', crit: 'crit' }[l] || 'off');
const HomePage = {
  props: { overview: Object, servers: { type: Array, default: () => [] }, aiReady: Boolean, active: Boolean },
  emits: ['refresh', 'ask', 'go', 'server', 'stats', 'plan', 'add', 'log'],
  setup(props, { emit }) {
    const draft = ref('');
    const ov = computed(() => props.overview);
    const today = computed(() => new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }));
    const ask = text => { const t = (text || draft.value).trim(); if (t) { emit('ask', t); draft.value = ''; } };
    const patrol = () => emit('ask', '帮我把所有服务器、网站、证书和安全情况巡检一遍：先查数据，再按轻重缓急告诉我哪些需要处理，能修的给我清单。');

    const cards = computed(() => {
      const o = ov.value;
      if (!o) return [];
      const bad = o.servers.filter(s => s.level === 'warn' || s.level === 'crit');
      const worst = o.servers.some(s => s.level === 'crit') ? 'crit' : bad.length ? 'warn' : 'ok';
      const out = [{ id: 'servers', icon: 'server', label: '服务器', value: o.servers.length, unit: '台', level: worst,
        pill: bad.length ? `${bad.length} 台注意` : '正常', sub: bad.length ? bad.map(s => `${s.name} ${s.note}`).join(' · ') : o.servers.map(s => s.name).join('、') }];
      const v = o.visits;
      const change = v && v.pvBefore > 0 ? Math.round((v.pv - v.pvBefore) * 100 / v.pvBefore) : null;
      out.push({ id: 'sites', icon: 'chart', label: '网站', value: v ? v.sites : '—', unit: v ? '个' : '', level: v ? 'ok' : 'off', pill: v ? '今天' : '没有数据',
        sub: v ? `今天 PV ${fmtCount(v.pv)}${change == null ? '' : ` · 比昨天同期 ${change >= 0 ? '↑' : '↓'}${Math.abs(change)}%`}` : '在「访问统计」里选择数据来源' });
      const c = o.certs;
      out.push({ id: 'certs', icon: 'lock', label: '证书', value: c ? c.total : '—', unit: c ? '张' : '', level: c ? (c.attention ? c.level : 'ok') : 'off',
        pill: c ? (c.attention ? `${c.attention} 张要处理` : '正常') : '没有数据', sub: c && c.attention ? `${c.soonest}${c.days != null ? (c.days < 0 ? ' 已过期' : ` ${c.days} 天后到期`) : ''}` : (c ? '都在自动续签或有效期充足' : '腾讯云或 1Panel 的证书会显示在这里') });
      const sct = o.security;
      out.push({ id: 'security', icon: 'shield', label: '安全', value: sct ? sct.high : '—', unit: sct ? '个高风险 IP' : '', level: sct ? (sct.known && sct.unblocked ? 'crit' : 'ok') : 'off',
        pill: sct ? (sct.known ? (sct.unblocked ? `${sct.unblocked} 个未封禁` : '都已处理') : '最近 24 小时') : '没有数据', sub: sct ? '扫描后台、猜密码或攻击 · 最近 24 小时' : '经过 EdgeOne 或服务器日志统计后显示' });
      return out;
    });
    function openCard(id) {
      if (id === 'servers') { const s = ov.value.servers.find(x => x.level === 'warn' || x.level === 'crit') || ov.value.servers[0]; if (s) emit('server', s.id); }
      if (id === 'sites') emit('stats', 'logs', 'overview');
      if (id === 'certs') emit('go', 'certs');
      if (id === 'security') emit('stats', 'logs', 'security');
    }
    function doTodo(t) {
      if (t.kind === 'plan') emit('plan', t.id);
      else if (t.kind === 'cert') emit('go', 'certs');
      else if (t.kind === 'security') emit('stats', 'logs', 'security');
      else if (t.kind === 'notice') emit('go', 'inbox');
      else if (t.kind === 'monitor') emit('ask', `${t.title}（${t.meta}）。帮我排查原因，能修的话给我一份清单。`);
      else if (t.kind === 'update') emit('go', 'settings');
      else if (t.kind === 'account') emit('go', 'cloud');
      else if (t.kind === 'alarm') emit('go', 'monitor');
      else if (t.kind === 'server') {
        const s = ov.value.servers.find(x => x.id === t.id);
        emit('ask', `服务器 ${s ? s.name : ''} 提示「${s ? s.note : ''}」，帮我看看是怎么回事，要不要处理，怎么处理？`);
      }
    }

    // Today's views by hour, as a small line.
    const spark = computed(() => {
      const v = ov.value && ov.value.visits;
      if (!v || !v.hours || !v.hours.length) return null;
      const W = 300, H = 72, max = Math.max(...v.hours, 1);
      const X = i => (i * W / 23).toFixed(1), Y = n => (H - 4 - n / max * (H - 14)).toFixed(1);
      const line = v.hours.map((n, i) => (i ? 'L' : 'M') + X(i) + ' ' + Y(n)).join(' ');
      const last = v.hours.length - 1;
      return { line, area: line + ` L${X(last)} ${H} L0 ${H} Z`, x: X(last), y: Y(v.hours[last]), now: `0:00 → ${last}:59` };
    });
    const bar = v => v == null ? null : { w: Math.min(v, 100) + '%', cls: v >= 85 ? 'warn' : '' };
    return { draft, ov, today, ask, patrol, cards, openCard, doTodo, spark, bar, HOME_ASKS, TODO_ICON, levelDot, fmtCount, whenText };
  },
  template: `
  <div class="home">
    <div class="home-head">
      <div class="grow secondary">{{ today }}</div>
      <button class="plain" @click="$emit('refresh')"><ui-icon name="refresh"></ui-icon>刷新</button>
      <button class="primary" @click="patrol" :disabled="!aiReady || !servers.length"><ui-icon name="sparkles"></ui-icon>让 AI 巡检一遍</button>
    </div>

    <!-- First time -->
    <div class="group home-start" v-if="!servers.length">
      <div class="row stack"><b>三步开始</b><div class="small secondary">看状态、找问题、问 AI，任何修改都要你确认后才执行。</div></div>
      <div class="row"><span class="step-num" :class="{done: aiReady}">1</span><div class="grow"><b>设置 AI 模型</b><div class="small secondary">推荐 DeepSeek V4.1 Flash，便宜好用</div></div>
        <button @click="$emit('go', 'settings')">去设置</button></div>
      <div class="row"><span class="step-num">2</span><div class="grow"><b>添加服务器</b><div class="small secondary">填 IP、用户名和密码，或者选腾讯云上的服务器</div></div>
        <button class="primary" @click="$emit('add')">添加服务器</button></div>
      <div class="row"><span class="step-num">3</span><div class="grow"><b>识别环境</b><div class="small secondary">自动看出装了什么：1Panel、宝塔、网站、数据库……只读，不会改动任何东西</div></div></div>
    </div>

    <template v-if="ov && servers.length">
      <div class="home-cards">
        <button class="home-card" v-for="c in cards" :key="c.id" @click="openCard(c.id)">
          <span class="home-card-top"><ui-icon :name="c.icon"></ui-icon><span class="grow">{{ c.label }}</span>
            <span class="pill"><span class="sdot" :class="levelDot(c.level)"></span>{{ c.pill }}</span></span>
          <span class="home-card-value">{{ c.value }}<small>{{ c.unit }}</small></span>
          <span class="home-card-sub"><span class="sdot phone-only" :class="levelDot(c.level)"></span>{{ c.sub }}</span>
        </button>
      </div>

      <div class="home-row">
        <section class="card home-todo">
          <header class="card-head"><h3>需要你处理</h3><span class="side-count" v-if="ov.todo.length">{{ ov.todo.length }}</span><span class="grow"></span>
            <button class="link small" @click="$emit('go', 'inbox')">全部 ›</button></header>
          <div class="home-empty" v-if="!ov.todo.length"><span class="sdot good"></span>现在没有要处理的事</div>
          <div class="todo-row" v-for="(t, i) in ov.todo" :key="i">
            <span class="todo-icon" :class="'lv-' + t.level"><ui-icon :name="TODO_ICON[t.level] || 'info'"></ui-icon></span>
            <div class="grow"><div class="todo-title">{{ t.title }}</div><div class="small secondary" v-if="t.meta">{{ t.meta }}</div></div>
            <button :class="t.kind === 'plan' ? 'primary' : ''" @click="doTodo(t)">{{ t.action }}</button>
          </div>
        </section>
        <section class="card home-ask">
          <header class="card-head"><ui-icon name="sparkles" class="home-ask-icon"></ui-icon><h3>问 AI</h3></header>
          <p class="small secondary">用大白话说想做的事，它先查清楚再回答；要改东西会先给你清单。</p>
          <textarea v-model="draft" rows="3" placeholder="比如：今天下午流量为什么涨了？" aria-label="问 AI" @keydown.enter.exact.prevent="ask()"></textarea>
          <div class="home-asks"><button v-for="q in HOME_ASKS" :key="q" class="chip" @click="ask(q)">{{ q }}</button></div>
          <div class="home-ask-foot"><span class="grow"></span>
            <button class="primary icon-only round" @click="ask()" :disabled="!draft.trim()" title="发送" aria-label="发送"><ui-icon name="arrow-up"></ui-icon></button></div>
        </section>
      </div>

      <div class="home-row three">
        <section class="card">
          <header class="card-head"><h3>服务器</h3></header>
          <div class="srv-grid srv-head small tertiary"><span>名称</span><span>CPU</span><span>内存</span><span>磁盘</span></div>
          <button class="srv-grid srv-row" v-for="s in ov.servers" :key="s.id" @click="$emit('server', s.id)">
            <span class="srv-name"><span class="sdot" :class="levelDot(s.level)"></span><span><b :title="s.name">{{ s.name }}</b><span class="small tertiary block">{{ s.level === 'unknown' ? s.note : ({ '1panel': '1Panel', bt: '宝塔', linux: 'Linux' }[s.adapter] || '') }}</span></span></span>
            <span v-for="(m, k) in [s.cpuPct, s.memPct, s.diskPct]" :key="k" class="srv-metric">
              <template v-if="m != null"><span class="mini-bar"><span :class="bar(m).cls" :style="{ width: bar(m).w }"></span></span><span :class="{ 'warn-text': m >= 85 }">{{ m }}%</span></template>
              <span class="tertiary" v-else>—</span>
            </span>
          </button>
        </section>
        <section class="card">
          <header class="card-head"><h3>今天的访问</h3><span class="grow"></span><button class="link small" @click="$emit('stats', 'logs', 'overview')">统计 ›</button></header>
          <template v-if="ov.visits">
            <div class="home-pv"><b>{{ fmtCount(ov.visits.pv) }}</b><span class="secondary">PV</span>
              <span class="small secondary" v-if="ov.visits.pvBefore">比昨天同期 {{ ov.visits.pv >= ov.visits.pvBefore ? '↑' : '↓' }}{{ Math.abs(Math.round((ov.visits.pv - ov.visits.pvBefore) * 100 / ov.visits.pvBefore)) }}%</span></div>
            <svg v-if="spark" class="home-spark" viewBox="0 0 300 72" preserveAspectRatio="none" role="img" aria-label="今天每小时的访问量">
              <path :d="spark.area" class="spark-area"></path><path :d="spark.line" class="spark-line"></path>
              <circle :cx="spark.x" :cy="spark.y" r="3.5" class="spark-dot"></circle></svg>
            <div class="small tertiary" v-if="spark">{{ ov.visits.title }} · {{ spark.now }}</div>
            <div class="home-empty" v-else>今天还没有按小时的数据，打开「访问统计」可以看明细。</div>
          </template>
          <div class="home-empty" v-else>还没有访问数据，打开「访问统计」选择数据来源。</div>
        </section>
        <section class="card">
          <header class="card-head"><h3>最近的变更</h3><span class="grow"></span><button class="link small" @click="$emit('go', 'logs')">记录 ›</button></header>
          <div class="home-empty" v-if="!ov.changes.length">还没有执行过修改</div>
          <button class="change-row" v-for="c in ov.changes" :key="c.id" @click="$emit('log', c.id)">
            <span class="small tertiary change-when">{{ whenText(c.startedAt) }}</span>
            <span class="grow"><span class="ellipsis block" :title="c.note || c.title">{{ c.note || c.title }}</span><span class="small secondary">{{ c.serverName }}{{ c.status === 'undone' || c.undoneBy ? ' · 已撤销' : c.status !== 'done' ? ' · 没有成功' : '' }}</span></span>
          </button>
        </section>
      </div>
    </template>
    <div class="home-skeleton" v-else-if="servers.length" aria-hidden="true">
      <div class="sk-cards"><div class="sk-card" v-for="i in 4" :key="i"></div></div>
      <div class="sk-block"></div>
      <div class="sk-row"><div class="sk-block"></div><div class="sk-block"></div></div>
    </div>
  </div>`,
};

// The server workbench: one server's page, in tabs. 终端 and 文件 stay pages
// of their own (their sessions and uploads outlive the tab), opened from
// the buttons at the top.
const SERVER_TABS = [{ id: 'overview', text: '概览' }, { id: 'sites', text: '网站' }, { id: 'apps', text: '应用' },
  { id: 'security', text: '安全与备份' }, { id: 'history', text: '执行记录' }, { id: 'connection', text: '连接设置' }];

// What a finding's button offers, by its title. Every one goes to the AI,
// which looks first and proposes a checklist.
const FINDING_FIX = [
  [/没有 swap/, '加 swap', '给这台服务器加一个大小合适的 swap'],
  [/内存/, '优化内存', '看看是什么占用了内存，能怎么优化'],
  [/磁盘/, '清理磁盘', '看看是什么占用了磁盘空间，哪些可以安全清理'],
  [/SSH/, '加固 SSH', '在不把我锁在外面的前提下加固 SSH 登录'],
  [/服务启动失败|Docker/, '排查', '查一下原因并修复'],
];
const findingFix = f => {
  if (f.level === 'info' && /不是 root/.test(f.title)) return null;
  const hit = FINDING_FIX.find(([re]) => re.test(f.title));
  return hit ? { label: hit[1], ask: hit[2] } : { label: '让 AI 处理', ask: '看看怎么处理' };
};

// A ring gauge, like the widgets on a phone.
const RING_C = 2 * Math.PI * 23;
const ServerRing = {
  props: { pct: Number, level: String },
  setup(props) {
    const dash = computed(() => `${(RING_C * Math.min(100, Math.max(0, props.pct || 0)) / 100).toFixed(1)} ${RING_C.toFixed(1)}`);
    return { dash };
  },
  template: `<svg class="ring" viewBox="0 0 56 56" aria-hidden="true">
    <circle cx="28" cy="28" r="23" class="ring-track"></circle>
    <circle cx="28" cy="28" r="23" class="ring-value" :class="level" :stroke-dasharray="dash" transform="rotate(-90 28 28)"></circle>
  </svg>`,
};

const gbText = mb => mb >= 1024 ? (mb / 1024).toFixed(mb >= 10240 ? 0 : 1) + ' GB' : mb + ' MB';

const ServerOverview = {
  props: { view: Object, cloud: Object, active: Boolean, busy: Boolean },
  emits: ['ask', 'tab', 'site', 'discover', 'log'],
  setup(props, { emit }) {
    const p = computed(() => props.view && props.view.profile);
    const sv = computed(() => props.view && props.view.server);
    const sites = ref(null), sitesError = ref(''), recent = ref([]), samples = ref([]);
    const chartKind = ref('cpu');
    let seq = 0;
    async function load() {
      const s = sv.value;
      if (!s) return;
      const n = ++seq;
      api('GET', `/api/exec?server=${s.id}&changes=1`).then(r => { if (n === seq) recent.value = r.slice(0, 5); }).catch(() => {});
      api('GET', `/api/servers/${s.id}/metrics?hours=24`).then(r => { if (n === seq) samples.value = r; }).catch(() => {});
      if (!PANELS.includes(s.adapter)) { sites.value = null; sitesError.value = ''; return; }
      try {
        const r = await api('GET', `/api/websites?server=${s.id}`);
        if (n !== seq) return;
        const x = r.servers[0];
        sites.value = x && !x.noPanel && !x.error ? x.sites : null;
        sitesError.value = !x ? '' : x.noPanel ? '还没有配置' + (s.adapter === 'bt' ? '宝塔' : ' 1Panel ') + '接口' : x.error || '';
      } catch (e) { if (n === seq) sitesError.value = e.message; }
    }
    watch(() => [props.active, sv.value && sv.value.id, props.view && props.view.collectedAt], () => { if (props.active) load(); }, { immediate: true });

    const level = v => v >= 90 ? 'crit' : v >= 80 ? 'warn' : '';
    // The monitoring's last sample, when it is from the last ten minutes.
    const live = computed(() => {
      const l = samples.value[samples.value.length - 1];
      return l && Date.now() - new Date(l.at) < 10 * 60000 ? l : null;
    });
    const metrics = computed(() => {
      const x = p.value, out = [], l = live.value;
      if (!x) return out;
      const load1 = l ? l.load1 : parseFloat(String(x.load || '').split(/\s+/)[0]);
      if (x.cpuCores && !isNaN(load1)) {
        const v = l ? Math.round(l.cpu) : Math.min(100, Math.round(load1 * 100 / x.cpuCores));
        out.push({ label: 'CPU', pct: v, level: level(v), sub: `${x.cpuCores} 核 · 负载 ${load1}` });
      }
      const m = x.memory;
      if (m && m.totalMB) {
        const v = l ? Math.round(l.mem) : Math.round((m.totalMB - m.availableMB) * 100 / m.totalMB);
        const noSwap = !m.swapTotalMB;
        out.push({ label: '内存', pct: v, level: level(v) || (noSwap && v >= 70 ? 'warn' : ''),
          sub: `${gbText(Math.round(m.totalMB * v / 100))} / ${gbText(m.totalMB)}` + (noSwap ? ' · 没有 swap' : '') });
      }
      const d = (x.disks || []).find(d => d.mount === '/');
      if (d) {
        const v = l ? Math.round(l.disk) : d.usePct;
        out.push({ label: '磁盘', pct: v, level: level(v), sub: l ? `共 ${d.size}` : `${d.used} / ${d.size}` });
      }
      const c = props.cloud;
      if (c && c.trafficTotal) {
        const v = Math.round(c.trafficUsed * 100 / c.trafficTotal);
        out.push({ label: '流量包', pct: v, level: level(v), sub: `本月 ${fmtBytes(c.trafficUsed)} / ${fmtBytes(c.trafficTotal)}` });
      }
      return out;
    });
    const findings = computed(() => (p.value && p.value.findings || []).map(f => ({ ...f, fix: findingFix(f) })));
    const tone = l => ({ danger: 'crit', warn: 'warn' }[l] || 'info');
    function fix(f) {
      emit('ask', `服务器「${sv.value.name}」：${f.title}（${f.detail}）。${f.fix.ask}，能改的话给我一份清单。`);
    }
    const programs = computed(() => {
      const list = (p.value && p.value.programs || []).slice(0, 5);
      const top = Math.max(1, ...list.map(g => g.memMB));
      return list.map(g => ({ ...g, w: Math.max(2, Math.round(g.memMB * 100 / top)) + '%' }));
    });
    const chart = computed(() => {
      const pts = samples.value.map(m => ({ t: Math.floor(new Date(m.at) / 1000), m }));
      if (pts.length < 2) return null;
      const k = chartKind.value;
      if (k === 'net') return { points: pts.map(x => ({ t: x.t, v: x.m.rx })), more: [{ label: '出', points: pts.map(x => ({ t: x.t, v: x.m.tx })), format: v => fmtBytes(v) + '/s' }], label: '入', format: v => fmtBytes(v) + '/s' };
      return { points: pts.map(x => ({ t: x.t, v: k === 'cpu' ? x.m.cpu : x.m.mem })), more: [], label: k === 'cpu' ? 'CPU' : '内存', format: v => Math.round(v) + '%' };
    });
    const plainSites = computed(() => p.value && p.value.websites || []);
    const shownSites = computed(() => (sites.value || []).slice(0, 6));
    return { live, chart, chartKind, p, sv, sites, sitesError, recent, metrics, findings, tone, fix, programs, plainSites, shownSites,
      SITE_TYPES, PANELS, certLeft, certLevel, whenText, gbText };
  },
  template: `
  <div class="wb-overview">
    <div class="wb-rings" v-if="metrics.length">
      <div class="wb-ring card" v-for="m in metrics" :key="m.label" :title="live && m.label !== '流量包' ? '两分钟前的实时数据' : ''">
        <div class="wb-ring-gauge"><server-ring :pct="m.pct" :level="m.level"></server-ring><b>{{ m.pct }}<small>%</small></b></div>
        <div class="grow"><div class="wb-ring-label">{{ m.label }}</div><div class="small" :class="m.level ? 'st-' + m.level + '-text' : 'secondary'">{{ m.sub }}</div></div>
      </div>
    </div>

    <section class="card" v-if="chart">
      <header class="card-head"><h3>最近 24 小时</h3><span class="small tertiary">{{ live ? '每两分钟采样' : '最近没有采样' }}</span><span class="grow"></span>
        <span class="segmented small"><button :class="{on: chartKind === 'cpu'}" @click="chartKind = 'cpu'">CPU</button><button :class="{on: chartKind === 'mem'}" @click="chartKind = 'mem'">内存</button><button :class="{on: chartKind === 'net'}" @click="chartKind = 'net'">网络</button></span></header>
      <line-chart :points="chart.points" :more="chart.more" :label="chart.label" :format="chart.format" :span="24"></line-chart>
    </section>

    <section class="card wb-checks">
      <header class="card-head"><h3>体检结果</h3><span class="small tertiary" v-if="view.collectedAt">{{ whenText(view.collectedAt) }} · 只读检查</span>
        <span class="grow"></span><button class="plain small" @click="$emit('discover')" :disabled="busy"><ui-icon name="refresh"></ui-icon>重新识别</button></header>
      <div class="home-empty" v-if="!findings.length"><span class="sdot good"></span>一切正常，没有发现需要处理的问题</div>
      <div class="wb-check" v-for="(f, i) in findings" :key="i">
        <span class="wb-check-icon" :class="'st-' + tone(f.level)"><ui-icon :name="f.level === 'danger' ? 'alert' : f.level === 'warn' ? 'warn' : 'info'"></ui-icon></span>
        <div class="grow"><div>{{ f.title }}</div><div class="small secondary">{{ f.detail }}</div></div>
        <button v-if="f.fix" @click="fix(f)">{{ f.fix.label }}</button>
      </div>
    </section>

    <div class="wb-row">
      <section class="card">
        <header class="card-head"><h3>网站</h3><span class="grow"></span>
          <button class="link small" v-if="PANELS.includes(sv.adapter)" @click="$emit('tab', 'sites')">全部 ›</button></header>
        <template v-if="PANELS.includes(sv.adapter)">
          <div class="home-empty" v-if="sitesError"><span class="sdot warn"></span>{{ sitesError }}
            <button class="link small" v-if="sitesError.includes('接口')" @click="$emit('tab', 'connection')">去填写</button></div>
          <div class="home-empty" v-else-if="!sites"><span class="spinner inline"></span>正在读取……</div>
          <div class="home-empty" v-else-if="!sites.length">这台服务器上还没有网站</div>
          <button class="wb-site" v-for="x in shownSites" :key="x.id" @click="$emit('site', x.id)">
            <span class="sdot" :class="x.running ? 'good' : 'off'"></span>
            <span class="grow"><span class="block ellipsis">{{ x.domain }}</span><span class="small tertiary">{{ SITE_TYPES[x.type] || x.type }}{{ x.app ? ' · ' + x.app : '' }}</span></span>
            <span class="small" v-if="x.https" :class="certLevel(x.certDays) === 'good' ? 'secondary' : 'st-' + certLevel(x.certDays) + '-text'">HTTPS {{ certLeft(x.certDays) }}</span>
            <span class="small st-warn-text" v-else>没开 HTTPS</span>
          </button>
          <div class="small tertiary wb-more" v-if="sites && sites.length > shownSites.length">还有 {{ sites.length - shownSites.length }} 个</div>
        </template>
        <template v-else>
          <div class="home-empty" v-if="!plainSites.length">没有发现网站</div>
          <div class="wb-site" v-for="w in plainSites.slice(0, 8)" :key="w"><span class="grow ellipsis">{{ w }}</span></div>
          <div class="small tertiary wb-more">网站管理支持 1Panel 和宝塔；这里是识别时在 Nginx 配置里看到的网站</div>
        </template>
      </section>

      <section class="card">
        <header class="card-head"><h3>应用和服务</h3><span class="small tertiary">按内存</span><span class="grow"></span>
          <button class="link small" @click="$emit('tab', 'apps')">全部 ›</button></header>
        <div class="home-empty" v-if="!programs.length">重新识别后显示占内存最多的程序</div>
        <div class="wb-app" v-for="g in programs" :key="g.name">
          <div class="wb-app-top"><span class="grow ellipsis">{{ g.name }}<span class="small tertiary" v-if="g.procs > 1"> · {{ g.procs }} 个进程</span></span><span class="small secondary num">{{ gbText(g.memMB) }}</span></div>
          <div class="wb-app-bar"><div :style="{ width: g.w }"></div></div>
        </div>
      </section>
    </div>

    <section class="card">
      <header class="card-head"><h3>最近在这台服务器上</h3><span class="grow"></span><button class="link small" @click="$emit('tab', 'history')">执行记录 ›</button></header>
      <div class="home-empty" v-if="!recent.length">还没有执行过修改</div>
      <button class="change-row" v-for="c in recent" :key="c.id" @click="$emit('log', c.id)">
        <span class="small tertiary change-when">{{ whenText(c.startedAt) }}</span>
        <span class="grow"><span class="ellipsis block" :title="c.note || c.title">{{ c.note || c.title }}</span>
          <span class="small secondary">{{ c.status === 'undone' || c.undoneBy ? '已撤销' : c.status === 'done' ? '已完成' : '没有成功' }}</span></span>
      </button>
    </section>
  </div>`,
};

const ServerApps = {
  props: { profile: Object, collectedAt: String, server: Number, serverName: String, adapter: String },
  emits: ['ask'],
  setup(props) {
    const p = computed(() => props.profile || {});
    const programs = computed(() => p.value.programs || []);
    const containers = computed(() => (p.value.docker && p.value.docker.list) || []);
    const services = computed(() => p.value.services || { running: [], failed: [] });
    const panelApps = computed(() => (p.value.panel && p.value.panel.apps) || []);
    const runtimes = computed(() => (p.value.panel && p.value.panel.runtimes) || []);

    // Changes, each a checklist.
    const plan = ref(null), planning = ref(false), formError = ref('');
    async function propose(body) {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', `/api/servers/${props.server}/apps/plan`, body);
        dbForm.open = false;
        return true;
      } catch (e) { if (dbForm.open) formError.value = e.message; else notify(e.message, 'error'); return false; }
      finally { planning.value = false; }
    }
    const svc = ref('');
    const restartService = name => propose({ op: 'service_restart', name });
    const restartContainer = c => propose({ op: 'container_restart', name: c.name });

    // MySQL on 1Panel.
    const dbs = reactive({ apps: null, loading: false, error: '' });
    async function loadDBs(force) {
      if (props.adapter !== '1panel' || !props.server) return;
      const server = props.server;
      dbs.loading = true; dbs.error = '';
      try {
        dbs.apps = await pageGet(`/api/servers/${server}/databases`, {
          force: force === true, fresh: d => { if (props.server === server) dbs.apps = d; },
        });
      } catch (e) { dbs.error = e.message; } finally { dbs.loading = false; }
    }
    watch(() => props.server, () => { dbs.apps = null; loadDBs(); }, { immediate: true });
    const dbForm = reactive({ open: false, app: '', name: '', user: '', access: '%' });
    function openDB(app) { formError.value = ''; Object.assign(dbForm, { open: true, app: app.app, name: '', user: '', access: '%' }); }
    const createDB = () => propose({ op: 'db_create', app: dbForm.app, name: dbForm.name.trim(), user: dbForm.user.trim(), access: dbForm.access });
    const backupDB = (app, d) => propose({ op: 'db_backup', app: app.app, name: d.name });
    function deleteDB(app, d) {
      if (!confirm(`删除数据库 ${d.name} 和它的用户 ${d.user}？会先生成一份清单：删除前先备份，删除后不能一键撤销。`)) return;
      propose({ op: 'db_delete', app: app.app, name: d.name });
    }
    // Waiting on a checklist stops when the tab is left.
    let gone = false;
    onUnmounted(() => { gone = true; });
    async function closePlan() {
      const pl = plan.value;
      plan.value = null;
      if (!pl) return;
      for (let i = 0; i < 100; i++) {
        await new Promise(r => setTimeout(r, 3000));
        if (gone) return;
        try {
          const now = await api('GET', `/api/plans/${pl.id}`);
          if (now.status === 'running') continue;
          loadDBs();
        } catch { /* looked at again when the tab opens */ }
        return;
      }
    }
    return { p, programs, containers, services, panelApps, runtimes, gbText, whenText, plan, planning, formError, svc, restartService, restartContainer,
      dbs, loadDBs, dbForm, openDB, createDB, backupDB, deleteDB, closePlan };
  },
  template: `
  <div class="wb-apps">
    <p class="small tertiary">来自{{ collectedAt ? ' ' + whenText(collectedAt) + '的' : '最近一次' }}识别。要更新，点「重新识别」。重启和数据库的修改都会先生成清单，确认后才执行。</p>

    <div class="group-title">占内存最多的程序</div>
    <div class="group">
      <div class="row secondary" v-if="!programs.length">重新识别后显示</div>
      <div class="table-wrap" v-else>
        <table class="table">
          <thead><tr><th>程序</th><th class="num">进程</th><th class="num">内存</th><th class="num">CPU</th><th>用户</th></tr></thead>
          <tbody><tr v-for="g in programs" :key="g.name"><td>{{ g.name }}</td><td class="num">{{ g.procs }}</td><td class="num nowrap">{{ gbText(g.memMB) }}</td>
            <td class="num">{{ g.cpu.toFixed(1) }}%</td><td class="secondary">{{ g.user }}</td></tr></tbody>
        </table>
      </div>
    </div>

    <template v-if="containers.length || (p.docker && p.docker.status && p.docker.status !== 'no')">
      <div class="group-title">Docker 容器</div>
      <div class="group">
        <div class="row secondary" v-if="p.docker.status === 'unreachable'">Docker 已安装但连接不上，服务可能没有运行</div>
        <div class="row secondary" v-else-if="!containers.length">没有容器</div>
        <div class="table-wrap" v-else>
          <table class="table">
            <thead><tr><th>容器</th><th>镜像</th><th>状态</th><th class="num">内存</th><th class="num">CPU</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
            <tbody><tr v-for="c in containers" :key="c.name"><td>{{ c.name }}<div class="small tertiary" v-if="c.ports">{{ c.ports }}</div></td><td class="secondary">{{ c.image }}</td>
              <td class="nowrap"><span class="sdot" :class="c.running ? 'good' : 'off'"></span>{{ c.status }}</td>
              <td class="num nowrap">{{ c.mem ? c.mem.split(' / ')[0] : '—' }}</td><td class="num">{{ c.cpu || '—' }}</td>
              <td class="site-ops"><button class="link small" @click="restartContainer(c)" :disabled="planning">重启</button></td></tr></tbody>
          </table>
        </div>
      </div>
    </template>

    <div class="group-title">系统服务</div>
    <div class="group">
      <div class="row" v-if="services.failed && services.failed.length"><span class="k"><span class="sdot crit"></span>启动失败</span>
        <span class="v">{{ services.failed.join('、') }}</span>
        <button @click="$emit('ask', '这台服务器上的服务 ' + services.failed.join('、') + ' 启动失败，帮我查一下原因并修复')">让 AI 排查</button></div>
      <div class="row"><span class="k">正在运行</span><span class="v"><span class="tags" v-if="services.running && services.running.length"><span class="tag" v-for="s in services.running" :key="s">{{ s }}</span></span><template v-else>—</template></span></div>
      <div class="row" v-if="(services.running && services.running.length) || (services.failed && services.failed.length)"><span class="k">重启服务</span>
        <span class="v"><select v-model="svc" aria-label="要重启的服务"><option value="">选择服务</option>
          <option v-for="s in [...(services.failed || []), ...(services.running || [])]" :key="s" :value="s">{{ s }}</option></select></span>
        <button @click="restartService(svc)" :disabled="!svc || planning">生成清单</button></div>
    </div>

    <template v-if="adapter === '1panel'">
      <div class="group-title group-title-row"><span class="grow">数据库</span><fresh-note :data="dbs.apps"></fresh-note>
        <button class="plain icon-only" @click="loadDBs(true)" :disabled="dbs.loading" title="刷新" aria-label="刷新数据库"><ui-icon name="refresh"></ui-icon></button></div>
      <div class="notice" v-if="dbs.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ dbs.error }}</div>
      <div class="notice" v-if="dbs.loading && !dbs.apps"><span class="spinner"></span>正在读取数据库……</div>
      <div class="group" v-if="dbs.apps && !dbs.apps.length"><div class="row secondary">1Panel 里没有安装 MySQL 或 MariaDB</div></div>
      <template v-for="a in dbs.apps || []" :key="a.app">
        <div class="group">
          <div class="row"><span class="grow"><b>{{ a.app }}</b><span class="small secondary"> · {{ a.kind === 'mariadb' ? 'MariaDB' : 'MySQL' }} {{ a.version }}</span>
            <span class="small block" v-if="!a.running"><span class="sdot crit"></span>没有运行</span></span>
            <button class="plain small" @click="openDB(a)" :disabled="planning"><ui-icon name="plus"></ui-icon>新建数据库</button></div>
          <div class="row small secondary" v-if="a.error"><ui-icon name="alert" class="st-crit"></ui-icon><span class="grow">{{ a.error }}</span></div>
          <div class="row" v-for="d in a.databases" :key="d.name">
            <span class="grow"><b>{{ d.name }}</b><span class="small tertiary block">用户 {{ d.user }} · {{ d.access === '%' ? '任何地址可连' : d.access === 'localhost' ? '只能本机连' : d.access }}<template v-if="d.note"> · {{ d.note }}</template></span></span>
            <button class="plain small" @click="backupDB(a, d)" :disabled="planning">备份</button>
            <button class="link small danger" @click="deleteDB(a, d)" :disabled="planning">删除</button>
          </div>
          <div class="row small secondary" v-if="!a.databases.length && !a.error">还没有数据库</div>
        </div>
      </template>
      <p class="small tertiary" v-if="dbs.apps && dbs.apps.length">密码在 1Panel「数据库」页面查看和修改；Miao Panel 不保存数据库密码。</p>
    </template>

    <template v-if="panelApps.length || runtimes.length || (p.databases && p.databases.length) || (p.wordpress && p.wordpress.length) || (p.java && p.java.length)">
      <div class="group-title">面板应用和运行环境</div>
      <div class="group">
        <div class="row" v-if="panelApps.length"><span class="k">面板应用</span><span class="v"><span class="tags"><span class="tag" v-for="a in panelApps" :key="a">{{ a }}</span></span></span></div>
        <div class="row" v-if="runtimes.length"><span class="k">PHP 运行环境</span><span class="v">{{ runtimes.join('、') }}</span></div>
        <div class="row" v-if="p.databases && p.databases.length"><span class="k">数据库</span><span class="v">{{ p.databases.join('、') }}</span></div>
        <div class="row" v-for="w in p.wordpress" :key="w"><span class="k">WordPress</span><span class="v small">{{ w }}</span></div>
        <div class="row" v-for="j in p.java" :key="j"><span class="k">Java</span><span class="v small">{{ j }}</span></div>
      </div>
    </template>

    <!-- A new database -->
    <div class="sheet-mask" v-if="dbForm.open" @click.self="dbForm.open = false">
      <div class="sheet" role="dialog" aria-label="新建数据库">
        <h2>新建数据库</h2>
        <p>在 {{ dbForm.app }} 里新建数据库和用户，字符集 utf8mb4。密码随机生成，在 1Panel「数据库」页面查看。</p>
        <div class="group">
          <div class="row form"><span class="k">数据库名</span><span class="v"><input v-model="dbForm.name" placeholder="字母、数字和下划线，例如 shop" aria-label="数据库名" autocomplete="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">用户名</span><span class="v"><input v-model="dbForm.user" :placeholder="dbForm.name || '不填和数据库名一样'" aria-label="用户名" autocomplete="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">谁能连接</span><span class="v"><select v-model="dbForm.access" aria-label="谁能连接"><option value="%">任何地址（容器里的应用要连就选这个）</option><option value="localhost">只能在 MySQL 容器里连</option></select></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="dbForm.open = false">取消</button>
          <button class="primary" @click="createDB" :disabled="planning || !dbForm.name.trim()">生成清单</button></div>
      </div>
    </div>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效。</p>
        <plan-card :plan="plan" :server-name="serverName" @done="loadDBs"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};

// 云服务 › 云服务器: the lightweight and full servers in the Tencent Cloud
// and 阿里云 accounts, their expiry and traffic package, and one instance's
// monitoring, firewall and snapshots. Starting, stopping, rebooting,
// snapshots and firewall changes are checklists, confirmed first.
const CLOUD_STATES = { RUNNING: ['good', '运行中'], STOPPED: ['off', '已关机'], STARTING: ['warn', '正在开机'], STOPPING: ['warn', '正在关机'],
  REBOOTING: ['warn', '正在重启'], PENDING: ['warn', '创建中'], SHUTDOWN: ['off', '已关机'], TERMINATING: ['off', '正在退还'],
  RESETTING: ['warn', '正在重置'], UPGRADING: ['warn', '正在升级'], DISABLED: ['off', '已停用'] };
const cloudState = s => CLOUD_STATES[s] || ['off', s || '未知'];
const cloudKind = k => ({ lighthouse: '轻量应用服务器', cvm: '云服务器 CVM', swas: '轻量应用服务器', ecs: '云服务器 ECS' })[k] || k;
// A lightweight server has its own firewall; the others use a security group.
const cloudLight = k => k === 'lighthouse' || k === 'swas';
const CLOUD_NAMES = { tencent: '腾讯云', aliyun: '阿里云' };
// Where to pay: renewing, domains and topping up are done in the cloud's
// own console.
const CLOUD_CONSOLE = {
  tencent: { renew: 'https://console.cloud.tencent.com/account/renew', domain: 'https://console.cloud.tencent.com/domain', recharge: 'https://console.cloud.tencent.com/expense/recharge' },
  aliyun: { renew: 'https://usercenter2.aliyun.com/renew/manual', domain: 'https://dc.console.aliyun.com/next/index#/domain/list/all-domain', recharge: 'https://usercenter2.aliyun.com/finance/fund-management/recharge' },
};
const money = v => (v < 0 ? '-¥' : '¥') + Math.abs(Number(v || 0)).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dueWords = d => d < 0 ? '已过期' : d === 0 ? '今天到期' : `${d} 天后到期`;

const CloudPage = {
  // configured: Tencent Cloud's keys are set; aliyun: 阿里云's.
  props: { active: Boolean, request: Object, servers: { type: Array, default: () => [] }, configured: Boolean, aliyun: Boolean },
  emits: ['server', 'add', 'settings', 'ask'],
  setup(props, { emit }) {
    const list = ref(null), loading = ref(false), error = ref('');
    const open = ref(null); // { provider, region, id }
    const detail = ref(null), dLoading = ref(false), dError = ref('');
    const plan = ref(null), planning = ref(false), formError = ref('');
    const fw = reactive({ open: false, port: '', protocol: 'TCP', who: 'all', cidr: '', description: '' });
    const snap = reactive({ open: false, name: '' });
    const account = ref(null), aLoading = ref(false), aError = ref(''), showAll = ref(false);
    let seq = 0;

    const anyCloud = computed(() => props.configured || props.aliyun);
    // Both clouds at once; one that fails says so and the other still shows.
    let listSeq = 0;
    async function loadList(refresh) {
      if (!anyCloud.value) return;
      const n = ++listSeq;
      loading.value = true; error.value = '';
      const q = refresh ? '?refresh=1' : '';
      const clouds = [props.configured && 'tencent', props.aliyun && 'aliyun'].filter(Boolean);
      const got = await Promise.allSettled(clouds.map(c => api('GET', `/api/${c}/servers${q}`)));
      if (n !== listSeq) return; // a newer load, with other clouds, is on its way
      const out = { servers: [], errors: [], fetchedAt: '' };
      got.forEach((r, i) => {
        const name = CLOUD_NAMES[clouds[i]];
        if (r.status === 'rejected') { out.errors.push(name + '：' + r.reason.message); return; }
        out.servers.push(...r.value.servers.map(x => ({ ...x, provider: clouds[i] })));
        out.errors.push(...(r.value.errors || []).map(e => clouds.length > 1 ? name + '：' + e : e));
        if (r.value.fetchedAt > out.fetchedAt) out.fetchedAt = r.value.fetchedAt;
      });
      if (!out.servers.length && got.every(r => r.status === 'rejected')) error.value = out.errors.join('；');
      else list.value = out;
      loading.value = false;
    }
    // The accounts' money and what expires: kept ready by Miao Panel.
    let accSeq = 0;
    async function loadAccount(force) {
      if (!anyCloud.value) return;
      const n = ++accSeq;
      aLoading.value = true; aError.value = '';
      try {
        const d = await pageGet('/api/cloud/account', { force: force === true, fresh: d => { if (n === accSeq) account.value = d; } });
        if (n === accSeq) account.value = d;
      } catch (e) { if (n === accSeq) aError.value = e.message; }
      finally { if (n === accSeq) aLoading.value = false; }
    }
    // Everything prepaid and registered, soonest first; what needs the user.
    const dues = computed(() => {
      const a = account.value;
      if (!a) return [];
      return [...a.servers.map(x => ({ ...x, type: 'server' })), ...a.domains.map(x => ({ ...x, type: 'domain', kind: '域名' }))]
        .sort((x, y) => x.days - y.days);
    });
    const attention = computed(() => dues.value.filter(x => x.level !== 'ok'));
    const soon = computed(() => dues.value.filter(x => x.days <= 30));
    const renewURL = x => CLOUD_CONSOLE[x.provider][x.type === 'domain' ? 'domain' : 'renew'];
    // What needs saying about its renewal: the problem, or how it renews
    // (unknown for 阿里云's domains).
    const dueHow = x => x.level !== 'ok' && x.note ? x.note : x.type === 'domain' && x.provider === 'aliyun' ? '' : x.autoRenew ? '自动续费' : '手动续费';
    async function loadDetail(force) {
      const o = open.value;
      if (!o) return;
      const n = ++seq;
      dLoading.value = true; dError.value = '';
      const show = d => {
        const v = { ...d, instance: { ...d.instance, provider: o.provider } };
        pageMeta.set(v, metaOf(d));
        detail.value = v;
      };
      try {
        const d = await pageGet(`/api/${o.provider}/servers/${encodeURIComponent(o.region)}/${encodeURIComponent(o.id)}`, {
          force: force === true, fresh: d => { if (n === seq) show(d); },
        });
        if (n === seq) show(d);
      } catch (e) { if (n === seq) dError.value = e.message; }
      finally { if (n === seq) dLoading.value = false; }
    }
    function openOne(s) { open.value = { provider: s.provider || 'tencent', region: s.region, id: s.id }; detail.value = null; loadDetail(); }
    function back() { open.value = null; detail.value = null; loadList(); }
    watch(() => props.active, v => { if (v) { if (!list.value) loadList(); loadAccount(); if (open.value) loadDetail(); } }, { immediate: true });
    // Other keys, other servers: the list is read again, now or when shown.
    watch(() => [props.configured, props.aliyun], () => { list.value = null; account.value = null; if (props.active) { loadList(); loadAccount(); } });
    watch(() => props.request, r => { if (r && r.id) openOne(r); }, { immediate: true });

    const servers = computed(() => (list.value && list.value.servers) || []);
    const serverOf = id => props.servers.find(s => s.id === id);
    const inst = computed(() => detail.value && detail.value.instance);
    const daysTo = t => t ? Math.floor((new Date(t) - Date.now()) / 86400000) : null;
    function expiry(s) {
      if (!s.expiredTime) return { text: ['POSTPAID_BY_HOUR', 'POSTPAID'].includes(s.chargeType) ? '按量计费' : '', level: '' };
      const d = daysTo(s.expiredTime);
      const auto = s.renewFlag === 'NOTIFY_AND_AUTO_RENEW';
      const text = d < 0 ? '已过期' : `还剩 ${d} 天`;
      return { text: text + (auto ? ' · 自动续费' : ''), level: d < 0 ? 'crit' : d < 15 && !auto ? 'warn' : '', date: new Date(s.expiredTime).toLocaleDateString('zh-CN') };
    }
    const traffic = s => s.trafficTotal ? Math.min(100, Math.round(s.trafficUsed * 100 / s.trafficTotal)) : null;
    const trafficLevel = v => v >= 90 ? 'crit' : v >= 80 ? 'warn' : '';

    // A checklist for the server open, or for one in the renewal list.
    async function propose(body, target = open.value) {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', `/api/${target.provider}/servers/plan`, { instance: target.id, region: target.region, ...body });
        fw.open = false; snap.open = false;
      } catch (e) { formError.value = e.message; if (!fw.open && !snap.open) notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    const power = op => propose({ op });
    function openFirewall() { Object.assign(fw, { open: true, port: '', protocol: 'TCP', who: 'all', cidr: '', description: '' }); formError.value = ''; }
    function submitFirewall() {
      propose({ op: 'firewall_open', port: fw.port.trim(), protocol: fw.protocol, cidr: fw.who === 'all' ? '0.0.0.0/0' : fw.cidr.trim(), description: fw.description.trim() });
    }
    function closeRule(r) {
      propose({ op: 'firewall_close', port: r.port, protocol: r.protocol, cidr: r.source });
    }
    function openSnap() { Object.assign(snap, { open: true, name: '' }); formError.value = ''; }
    function submitSnap() { propose({ op: 'snapshot', name: snap.name.trim() }); }
    // Back to a snapshot: the checklist snapshots the disk as it is first.
    const rollback = sn => propose({ op: 'rollback', snapshot: sn.id });
    const autoRenew = s => s.renewFlag === 'NOTIFY_AND_AUTO_RENEW';
    // Automatic renewal can be switched here for prepaid servers, except
    // 阿里云's lightweight ones.
    const canRenew = s => !!s && !!s.expiredTime && s.chargeType === 'PREPAID' && s.kind !== 'swas';
    const renew = (on, target) => propose({ op: on ? 'renew_on' : 'renew_off' }, target || open.value);
    // Closed while it still runs: look again once it has finished.
    let gone = false;
    onUnmounted(() => { gone = true; });
    async function closePlan() {
      const p = plan.value;
      plan.value = null;
      if (!p) return;
      for (let i = 0; i < 100; i++) {
        await new Promise(r => setTimeout(r, 3000));
        if (gone) return;
        try {
          const now = await api('GET', `/api/plans/${p.id}`);
          if (now.status === 'running') continue;
          await loadList(true); loadDetail(); loadAccount();
        } catch { /* looked at again when the page opens */ }
        return;
      }
    }
    function planDone() { loadList(true); loadDetail(); loadAccount(); }
    const loginPort = r => /^(22|3389)$/.test(String(r.port)) || /\bALL\b/i.test(String(r.port));
    const metricFormat = m => v => (Math.round(v * 10) / 10) + ' ' + (m.unit === '%' ? '%' : m.unit || '');
    const snapState = s => ({ NORMAL: '可用', CREATING: '创建中', ROLLBACKING: '回滚中', FAILED: '失败' }[s.state] || s.state);
    const providerName = computed(() => CLOUD_NAMES[(open.value && open.value.provider) || 'tencent']);
    function ask() {
      const s = inst.value;
      emit('ask', `帮我看看${providerName.value}${cloudKind(s.kind)}「${s.name || s.id}」（${s.id}，${s.regionName}）的状况：监控、防火墙和到期，有没有需要处理的？`);
    }
    const planServer = computed(() => plan.value && plan.value.serverId && serverOf(plan.value.serverId) ? serverOf(plan.value.serverId).name : providerName.value);
    const both = computed(() => props.configured && props.aliyun);
    return { list, loading, error, open, detail, dLoading, dError, plan, planning, formError, fw, snap, servers, serverOf, inst,
      loadList, loadDetail, openOne, back, expiry, traffic, trafficLevel, power, openFirewall, submitFirewall, closeRule, openSnap, submitSnap,
      closePlan, planDone, loginPort, metricFormat, snapState, ask, cloudState, cloudKind, cloudLight, fmtBytes, anyCloud, providerName, planServer, both, CLOUD_NAMES,
      account, aLoading, aError, showAll, loadAccount, dues, attention, soon, renewURL, dueHow, autoRenew, canRenew, renew, money, dueWords, CLOUD_CONSOLE, rollback };
  },
  template: `
  <div class="cloud-page">
    <div class="group" v-if="!anyCloud">
      <div class="row"><ui-icon name="cloud" class="lg" style="color: var(--accent)"></ui-icon>
        <div class="grow">还没有配置云账号的密钥<span class="small secondary block">在「设置」里填写腾讯云的 SecretId 和 SecretKey，或阿里云的 AccessKey，就能在这里看到账号里的轻量应用服务器和云服务器。</span></div>
        <button class="primary" @click="$emit('settings')">去设置</button></div>
    </div>

    <!-- The instances -->
    <template v-else-if="!open">
      <div class="page-head"><p>{{ both ? '腾讯云和阿里云' : aliyun ? '阿里云' : '腾讯云' }}账号的余额和到期，以及账号里的轻量应用服务器和云服务器：流量包、监控、防火墙和快照。开关机、自动续费、快照和防火墙的修改都会先生成一份清单，确认后才执行。</p></div>

      <!-- The accounts: money and what expires -->
      <div class="group-title group-title-row">账户和续费<fresh-note :data="account"></fresh-note><span class="grow"></span>
        <span class="spinner inline" v-if="aLoading"></span>
        <button class="plain icon-only" @click="loadAccount(true)" :disabled="aLoading" title="刷新" aria-label="刷新账户和续费"><ui-icon name="refresh"></ui-icon></button></div>
      <div class="notice" v-if="aError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ aError }}<button class="plain" @click="loadAccount(true)">重试</button></div>
      <div class="notice" v-if="aLoading && !account"><span class="spinner"></span>正在读取余额和到期时间……</div>
      <template v-if="account">
        <div class="tiles acct-tiles">
          <div class="tile" v-for="b in account.balances" :key="b.provider">
            <div class="label">{{ CLOUD_NAMES[b.provider] }}余额</div>
            <template v-if="b.error"><div class="value tertiary">—</div><div class="sub" :title="b.error">读取失败：{{ b.error }}</div></template>
            <template v-else>
              <div class="value num">{{ money(b.available) }}</div>
              <div class="sub" v-if="b.owed > 0"><span class="st-crit-text">欠费 {{ money(b.owed) }}</span> · <a :href="CLOUD_CONSOLE[b.provider].recharge" target="_blank" rel="noopener">去充值</a></div>
              <div class="sub" v-else>可用余额 · <a :href="CLOUD_CONSOLE[b.provider].recharge" target="_blank" rel="noopener">充值</a></div>
            </template>
          </div>
          <div class="tile"><div class="label"><ui-icon name="clock"></ui-icon>30 天内到期</div><div class="value num">{{ soon.length }}</div>
            <div class="sub">{{ attention.length ? attention.length + ' 项需要处理' : soon.length ? '都会自动续费' : '包年包月的服务器和注册的域名' }}</div></div>
        </div>
        <div class="notice" v-for="e in account.errors" :key="e"><ui-icon name="warn" class="st-warn"></ui-icon>{{ e }}</div>
        <div class="group acct-due" v-if="attention.length || showAll">
          <div class="row" v-for="x in (showAll ? dues : attention)" :key="x.type + x.provider + (x.id || x.name)">
            <span class="sdot" :class="x.level === 'ok' ? 'good' : x.level"></span>
            <div class="grow acct-name"><div class="ellipsis">{{ x.name }}<span class="small secondary"> · {{ x.kind }}</span></div>
              <div class="small tertiary">{{ CLOUD_NAMES[x.provider] }} · {{ x.expires }} 到期<template v-if="dueHow(x)"> · {{ dueHow(x) }}</template></div></div>
            <span class="small nowrap" :class="x.level !== 'ok' ? 'st-' + x.level + '-text' : 'secondary'">{{ dueWords(x.days) }}</span>
            <button class="small" v-if="x.type === 'server' && x.canSwitch && !x.autoRenew" @click="renew(true, x)" :disabled="planning">开启自动续费</button>
            <a class="btn plain small" v-else :href="renewURL(x)" target="_blank" rel="noopener">去续费</a>
          </div>
        </div>
        <div class="acct-more" v-if="dues.length > attention.length">
          <button class="link small" @click="showAll = !showAll">{{ showAll ? '只看需要处理的' : attention.length ? '查看全部 ' + dues.length + ' 项到期时间' : '查看 ' + dues.length + ' 项到期时间（都不急）' }}</button></div>
      </template>

      <div class="group-title">服务器</div>
      <div class="stat-bar">
        <span class="small tertiary" v-if="list">{{ servers.length }} 台<span v-if="list.fetchedAt"> · 更新于 {{ new Date(list.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false }) }}</span></span>
        <span class="grow"></span>
        <button class="plain" @click="loadList(true)" :disabled="loading"><ui-icon name="refresh"></ui-icon>刷新</button>
      </div>
      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="notice" v-for="e in (list && list.errors) || []" :key="e"><ui-icon name="warn" class="st-warn"></ui-icon>{{ e }}</div>
      <div class="notice" v-if="loading && !list"><span class="spinner"></span>正在读取各个地域的服务器……</div>
      <div class="group" v-if="list && !servers.length"><div class="row secondary">这个账号里还没有轻量应用服务器或云服务器</div></div>
      <div class="group cloud-list" v-if="servers.length">
        <div class="table-wrap">
          <table class="table cloud-table">
            <thead><tr><th>服务器</th><th>状态</th><th>配置</th><th>公网 IP</th><th>到期</th><th>流量包</th><th>Miao Panel</th></tr></thead>
            <tbody>
              <tr v-for="s in servers" :key="s.provider + s.id" class="site-row" @click="openOne(s)">
                <td><div class="site-name">{{ s.name || s.id }}</div><div class="small tertiary"><template v-if="both">{{ CLOUD_NAMES[s.provider] }} · </template>{{ cloudKind(s.kind) }} · {{ s.regionName }}</div></td>
                <td class="nowrap"><span class="sdot" :class="cloudState(s.state)[0]"></span>{{ cloudState(s.state)[1] }}</td>
                <td class="nowrap">{{ s.cpu }} 核 · {{ s.memoryGB }} GB<div class="small tertiary">{{ s.diskGB }} GB 硬盘<span v-if="s.bandwidthMbps"> · {{ s.bandwidthMbps }} Mbps</span></div></td>
                <td class="nowrap mono small">{{ (s.publicIPs || [])[0] || '—' }}</td>
                <td class="nowrap"><span :class="expiry(s).level ? 'st-' + expiry(s).level + '-text' : ''">{{ expiry(s).text || '—' }}</span><div class="small tertiary" v-if="expiry(s).date">{{ expiry(s).date }}</div></td>
                <td class="cloud-traffic"><template v-if="traffic(s) != null">
                  <div class="small nowrap">{{ fmtBytes(s.trafficUsed) }} / {{ fmtBytes(s.trafficTotal) }}</div>
                  <div class="meter" :class="trafficLevel(traffic(s))" role="meter" :aria-valuenow="traffic(s)" aria-valuemin="0" aria-valuemax="100" aria-label="流量包用量"><div :style="{ width: traffic(s) + '%' }"></div></div></template>
                  <span class="tertiary" v-else>—</span></td>
                <td class="nowrap" @click.stop>
                  <button class="link small" v-if="s.serverId && serverOf(s.serverId)" @click="$emit('server', s.serverId)">{{ serverOf(s.serverId).name }} ›</button>
                  <button class="link small" v-else-if="(s.publicIPs || []).length" @click="$emit('add', s)">添加</button>
                  <span class="tertiary" v-else>—</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <!-- One instance -->
    <template v-else>
      <div class="site-head">
        <button class="plain" @click="back"><ui-icon name="chevron" class="flip"></ui-icon>云服务器</button>
        <template v-if="inst">
          <div class="grow site-title">
            <h2>{{ inst.name || inst.id }}</h2>
            <div class="small secondary"><span class="sdot" :class="cloudState(inst.state)[0]"></span>{{ cloudState(inst.state)[1] }} · {{ providerName }} · {{ cloudKind(inst.kind) }} · {{ inst.regionName }} · {{ inst.id }}</div>
          </div>
          <div class="site-actions">
            <button v-if="inst.serverId && serverOf(inst.serverId)" @click="$emit('server', inst.serverId)"><ui-icon name="server"></ui-icon>服务器页</button>
            <button @click="ask"><ui-icon name="sparkles"></ui-icon>让 AI 检查</button>
            <button v-if="inst.state === 'STOPPED'" class="primary" @click="power('start')" :disabled="planning">开机</button>
            <template v-else-if="inst.state === 'RUNNING'">
              <button @click="power('reboot')" :disabled="planning">重启</button>
              <button class="destructive" @click="power('stop')" :disabled="planning">关机</button>
            </template>
          </div>
        </template>
        <span class="grow" v-else></span>
        <span class="spinner inline" v-if="dLoading"></span>
      </div>
      <div class="site-fresh" v-if="detail"><fresh-note :data="detail"></fresh-note>
        <button class="plain icon-only" @click="loadDetail(true)" :disabled="dLoading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button></div>
      <div class="notice" v-if="dError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ dError }}<button class="plain" @click="loadDetail(true)">重试</button></div>
      <div class="notice" v-if="dLoading && !detail"><span class="spinner"></span>正在读取……</div>

      <template v-if="detail">
        <div class="group">
          <div class="row"><span class="k">配置</span><span class="v">{{ inst.cpu }} 核 · {{ inst.memoryGB }} GB 内存 · 系统盘 {{ inst.diskGB }} GB<span v-if="inst.bandwidthMbps"> · 带宽 {{ inst.bandwidthMbps }} Mbps</span></span></div>
          <div class="row"><span class="k">系统</span><span class="v">{{ inst.os || '—' }}</span></div>
          <div class="row"><span class="k">IP</span><span class="v mono small">{{ (inst.publicIPs || []).join('、') || '—' }}<span class="tertiary" v-if="(inst.privateIPs || []).length"> · 内网 {{ inst.privateIPs.join('、') }}</span></span></div>
          <div class="row"><span class="k">到期</span><span class="v"><span :class="expiry(inst).level ? 'st-' + expiry(inst).level + '-text' : ''">{{ expiry(inst).date ? expiry(inst).date + '（' + expiry(inst).text + '）' : expiry(inst).text || '—' }}</span></span>
            <template v-if="inst.expiredTime">
              <button class="plain small" v-if="canRenew(inst)" @click="renew(!autoRenew(inst))" :disabled="planning">{{ autoRenew(inst) ? '关闭自动续费' : '开启自动续费' }}</button>
              <a class="btn plain small" :href="CLOUD_CONSOLE[inst.provider || 'tencent'].renew" target="_blank" rel="noopener">去续费</a>
            </template></div>
          <div class="row stack" v-if="traffic(inst) != null">
            <div style="display: flex"><span>本月流量包</span><span class="secondary" style="margin-left: auto">已用 {{ fmtBytes(inst.trafficUsed) }} / {{ fmtBytes(inst.trafficTotal) }}</span></div>
            <div class="meter" :class="trafficLevel(traffic(inst))" role="meter" :aria-valuenow="traffic(inst)" aria-valuemin="0" aria-valuemax="100" aria-label="流量包用量"><div :style="{ width: traffic(inst) + '%' }"></div></div>
          </div>
        </div>

        <div class="group-title">最近 24 小时</div>
        <div class="notice" v-if="detail.metricError"><ui-icon name="warn" class="st-warn"></ui-icon>监控：{{ detail.metricError }}</div>
        <div class="cloud-metrics" v-if="detail.metrics.length">
          <section class="card" v-for="m in detail.metrics" :key="m.label">
            <header class="card-head"><h3>{{ m.label }}</h3><span class="small secondary num">现在 {{ metricFormat(m)(m.latest) }} · 平均 {{ metricFormat(m)(m.avg) }} · 最高 {{ metricFormat(m)(m.max) }}</span></header>
            <line-chart v-if="m.points.length" :points="m.points" :label="m.label" :format="metricFormat(m)" :span="24"></line-chart>
            <div class="home-empty" v-else>没有数据</div>
          </section>
        </div>

        <div class="group-title cloud-title">{{ cloudLight(inst.kind) ? '防火墙' : '安全组' }}<span class="tertiary small" v-if="detail.group">{{ detail.group }}（同一安全组的服务器共用这些规则）</span>
          <span class="grow"></span><button class="plain small" @click="openFirewall" :disabled="planning"><ui-icon name="plus"></ui-icon>放行端口</button></div>
        <div class="group">
          <div class="row" v-if="detail.firewallError"><ui-icon name="alert" class="st-crit"></ui-icon><span class="grow secondary">{{ detail.firewallError }}</span></div>
          <div class="row secondary" v-else-if="!detail.firewall.length">没有入站规则</div>
          <div class="table-wrap" v-else>
            <table class="table">
              <thead><tr><th>端口</th><th>协议</th><th>来源</th><th>策略</th><th>备注</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
              <tbody><tr v-for="(r, i) in detail.firewall" :key="i">
                <td class="mono">{{ r.port }}</td><td>{{ r.protocol }}</td>
                <td>{{ r.everyone ? '所有人' : r.source }}<span class="tertiary small cloud-cidr" v-if="r.everyone">{{ r.source }}</span></td>
                <td><span class="sdot" :class="r.action === 'ACCEPT' ? 'good' : 'off'"></span>{{ r.action === 'ACCEPT' ? '允许' : '拒绝' }}</td>
                <td class="secondary">{{ r.description || '' }}</td>
                <td class="site-ops"><button class="link small destructive" v-if="r.action === 'ACCEPT' && !loginPort(r)" @click="closeRule(r)" :disabled="planning">关闭</button>
                  <span class="small tertiary" v-else-if="loginPort(r)" title="远程登录用的端口，关掉会连不上">登录用</span></td>
              </tr></tbody>
            </table>
          </div>
        </div>

        <div class="group-title cloud-title">系统盘快照<span class="grow"></span><button class="plain small" @click="openSnap" :disabled="planning"><ui-icon name="plus"></ui-icon>创建快照</button></div>
        <div class="group">
          <div class="row" v-if="detail.snapshotError"><ui-icon name="alert" class="st-crit"></ui-icon><span class="grow secondary">{{ detail.snapshotError }}</span></div>
          <div class="row secondary" v-else-if="!detail.snapshots.length">还没有快照。大改之前做一个，出问题可以在这里一键回滚。</div>
          <div class="row" v-for="sn in detail.snapshots" :key="sn.id">
            <div class="grow"><div>{{ sn.name || sn.id }}</div><div class="small tertiary">{{ sn.id }}<span v-if="sn.created"> · {{ new Date(sn.created).toLocaleString('zh-CN', { hour12: false }) }}</span><span v-if="sn.sizeGB"> · {{ sn.sizeGB }} GB</span></div></div>
            <span class="small"><span class="sdot" :class="sn.state === 'NORMAL' ? 'good' : sn.state === 'FAILED' ? 'crit' : 'warn'"></span>{{ snapState(sn) }}<span v-if="sn.state === 'CREATING' && sn.percent"> {{ sn.percent }}%</span></span>
            <button class="link small destructive" v-if="sn.state === 'NORMAL'" @click="rollback(sn)" :disabled="planning" title="把系统盘换回这个快照时的样子（会先给现在的系统盘做一个快照）">回滚到这里</button>
          </div>
        </div>
      </template>
    </template>

    <!-- Opening a port -->
    <div class="sheet-mask" v-if="fw.open" @click.self="fw.open = false">
      <div class="sheet" role="dialog" aria-label="放行端口">
        <h2>放行端口</h2>
        <p>在{{ inst && cloudLight(inst.kind) ? '防火墙' : '安全组' }}里加一条允许访问的规则。只给自己用的端口（数据库、面板）最好只允许自己的 IP。<template v-if="inst && inst.provider === 'aliyun'">阿里云的一条规则只能是一个端口或一段范围。</template></p>
        <div class="group">
          <div class="row form"><span class="k">端口</span><span class="v"><input v-model="fw.port" placeholder="如 8080，或 8000-8100" aria-label="端口" autocomplete="off"></span></div>
          <div class="row form"><span class="k">协议</span><span class="v"><span class="segmented"><button :class="{on: fw.protocol === 'TCP'}" @click="fw.protocol = 'TCP'">TCP</button><button :class="{on: fw.protocol === 'UDP'}" @click="fw.protocol = 'UDP'">UDP</button></span></span></div>
          <div class="row form"><span class="k">允许谁</span><span class="v"><span class="segmented"><button :class="{on: fw.who === 'all'}" @click="fw.who = 'all'">所有人</button><button :class="{on: fw.who === 'ip'}" @click="fw.who = 'ip'">指定 IP</button></span></span></div>
          <div class="row form" v-if="fw.who === 'ip'"><span class="k">IP 或网段</span><span class="v"><input v-model="fw.cidr" placeholder="如 203.0.113.7 或 203.0.113.0/24" aria-label="IP 或网段" autocomplete="off"></span></div>
          <div class="row form"><span class="k">备注</span><span class="v"><input v-model="fw.description" placeholder="可以不填" aria-label="备注" autocomplete="off"></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="fw.open = false">取消</button>
          <button class="primary" @click="submitFirewall" :disabled="planning || !fw.port.trim() || (fw.who === 'ip' && !fw.cidr.trim())">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- Taking a snapshot -->
    <div class="sheet-mask" v-if="snap.open" @click.self="snap.open = false">
      <div class="sheet" role="dialog" aria-label="创建快照">
        <h2>创建快照</h2>
        <p>给系统盘做一个整盘备份，不影响运行。{{ inst && !cloudLight(inst.kind) ? '云服务器的快照按容量收费。' : '轻量应用服务器有免费的快照额度。' }}</p>
        <div class="group"><div class="row form"><span class="k">名称</span><span class="v"><input v-model="snap.name" placeholder="不填自动生成，如 升级前" aria-label="快照名称" autocomplete="off"></span></div></div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="snap.open = false">取消</button>
          <button class="primary" @click="submitSnap" :disabled="planning">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效。</p>
        <plan-card :plan="plan" :server-name="planServer" @done="planDone"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};

// 云服务 › CDN: Tencent Cloud's and 阿里云's accelerated domains together.
// Refreshing and prefetching the cache, turning acceleration on or off and
// (Tencent) HTTPS are checklists, confirmed first.
const CDN_STATUS = { online: ['good', '已启用'], offline: ['off', '已停用'], processing: ['warn', '部署中'], closing: ['warn', '关闭中'],
  rejected: ['crit', '审核未通过'], configuring: ['warn', '配置中'], configure_failed: ['crit', '配置失败'], checking: ['warn', '审核中'],
  check_failed: ['crit', '审核失败'], stopping: ['warn', '停用中'], deleting: ['warn', '删除中'] };
const cdnStatus = s => CDN_STATUS[s] || ['off', s || '未知'];
const CDN_TYPE = { web: '网页小文件', download: '下载大文件', media: '音视频' };
const CDN_AREA = { mainland: '中国境内', overseas: '境外', global: '全球' };
// A certificate covers a name itself, or one level under a wildcard.

const CdnPage = {
  props: { active: Boolean, configured: Boolean, aliyun: Boolean, cloudflare: Boolean },
  emits: ['settings', 'ask', 'audit'],
  setup(props, { emit }) {
    const data = ref(null), loading = ref(false), error = ref('');
    const plan = ref(null), planning = ref(false), formError = ref('');
    const search = ref('');
    const cache = reactive({ open: false, item: null, op: 'purge', dir: false, text: '' });
    const https = reactive({ open: false, item: null, choice: '' });
    const anyCloud = computed(() => props.configured || props.aliyun);
    let seq = 0;
    async function load(force) {
      if (!anyCloud.value) return;
      const n = ++seq;
      loading.value = true; error.value = '';
      try {
        const d = await pageGet('/api/cdn', { force: force === true, fresh: d => { if (n === seq) data.value = d; } });
        if (n === seq) data.value = d;
      } catch (e) { if (n === seq) error.value = e.message; }
      finally { if (n === seq) loading.value = false; }
    }
    watch(() => props.active, v => { if (v) load(); }, { immediate: true });
    watch(() => [props.configured, props.aliyun], () => { data.value = null; if (props.active) load(); });

    const domains = computed(() => {
      const q = search.value.trim().toLowerCase();
      return ((data.value && data.value.domains) || []).filter(d => !q || d.domain.includes(q) || (d.cname || '').includes(q) || d.origins.join(' ').includes(q));
    });
    const both = computed(() => props.configured && props.aliyun);
    const certsFor = d => ((data.value && data.value.certs) || []).filter(c => certCovers(c.names, d.domain));
    const expiresText = t => t ? String(t).slice(0, 10) : '';

    async function propose(body) {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/cdn/plan', body);
        cache.open = false; https.open = false;
      } catch (e) { formError.value = e.message; if (!cache.open && !https.open) notify(e.message, 'error'); }
      finally { planning.value = false; }
    }
    function openCache(d, op) {
      Object.assign(cache, { open: true, item: d, op, dir: false, text: '' });
      formError.value = '';
    }
    function submitCache() {
      const d = cache.item;
      const targets = cache.text.split(/[\n,，\s]+/).map(x => x.trim()).filter(Boolean);
      propose({ provider: d.provider, domain: d.domain, op: cache.op, dir: cache.dir, targets });
    }
    function openHTTPS(d) {
      const certs = certsFor(d);
      Object.assign(https, { open: true, item: d, choice: d.certId && certs.some(c => c.id === d.certId) ? d.certId : certs.length ? certs[0].id : 'new' });
      formError.value = '';
    }
    function submitHTTPS() {
      const d = https.item;
      propose({ provider: d.provider, domain: d.domain, op: 'https', cert: https.choice === 'off' ? '' : https.choice });
    }
    const toggle = d => propose({ provider: d.provider, domain: d.domain, op: d.status === 'online' ? 'off' : 'on' });
    function ask(d) {
      emit('ask', `帮我看看${CLOUD_NAMES[d.provider]} CDN 加速域名 ${d.domain} 的状况：解析是不是指向了 CDN、源站和 HTTPS 配置对不对，有没有需要处理的？`);
    }
    function planDone() { load(true); }
    function closePlan() { plan.value = null; load(); }
    return { data, loading, error, plan, planning, formError, search, cache, https, anyCloud, domains, both, certsFor, expiresText,
      load, openCache, submitCache, openHTTPS, submitHTTPS, toggle, ask, planDone, closePlan, cdnStatus, CDN_TYPE, CDN_AREA, CLOUD_NAMES };
  },
  template: `
  <div class="cdn-page">
    <div class="group" v-if="cloudflare" style="margin-bottom: 16px">
      <div class="row">
        <span class="cf-cloud-dot orange"></span>
        <div class="grow"><b>Cloudflare 边缘站点已连接</b><span class="small secondary block">Cloudflare 站点的 SSL/TLS 加密模式切换、橙云代理与全站/按网址缓存清理，统一在跨云工作台管理。</span></div>
        <button @click="$emit('audit')">Cloudflare 站点与缓存 ›</button>
      </div>
    </div>
    <div class="group" v-if="!anyCloud">
      <div class="row"><ui-icon name="layers" class="lg" style="color: var(--accent)"></ui-icon>
        <div class="grow">还没有配置腾讯云或阿里云的密钥<span class="small secondary block">在「设置」里填写腾讯云或阿里云的密钥，就能在这里管理国内/全球 CDN 加速域名。</span></div>
        <button class="primary" @click="$emit('settings')">去设置</button></div>
    </div>
    <template v-else>
      <div class="page-head"><p>{{ both ? '腾讯云和阿里云' : aliyun ? '阿里云' : '腾讯云' }}的 CDN 加速域名。改了网站的图片、脚本等静态文件，访客还看到旧的时刷新缓存；上线大文件前预热。启用、停用和 HTTPS 的修改都会先生成清单，确认后才执行。EdgeOne 的站点在「EdgeOne」页。</p></div>
      <div class="stat-bar">
        <span class="small tertiary" v-if="data">{{ data.domains.length }} 个域名 · <fresh-note :data="data"></fresh-note></span>
        <span class="grow"></span>
        <input class="cdn-search" type="search" v-model="search" placeholder="搜索域名或源站" aria-label="搜索域名或源站" autocomplete="off" spellcheck="false" @keydown.esc="search = ''" v-if="data && data.domains.length > 5">
        <button class="plain" @click="load(true)" :disabled="loading"><ui-icon name="refresh"></ui-icon>刷新</button>
      </div>
      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}<button class="plain" @click="load(true)">重试</button></div>
      <div class="notice" v-for="e in (data && data.errors) || []" :key="e"><ui-icon name="warn" class="st-warn"></ui-icon>{{ e }}</div>
      <div class="notice" v-if="loading && !data"><span class="spinner"></span>正在读取 CDN 加速域名……</div>
      <div class="group" v-if="data && !data.domains.length"><div class="row secondary">账号里还没有 CDN 加速域名。新增加速域名要在云控制台完成（涉及计费和备案）。</div></div>
      <div class="group" v-if="domains.length">
        <div class="table-wrap">
          <table class="table cdn-table">
            <thead><tr><th>加速域名</th><th>状态</th><th>CNAME</th><th>源站</th><th>HTTPS</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
            <tbody>
              <tr v-for="d in domains" :key="d.provider + d.domain">
                <td><div class="site-name">{{ d.domain }}</div><div class="small tertiary"><template v-if="both">{{ CLOUD_NAMES[d.provider] }} · </template>{{ CDN_TYPE[d.type] || d.type }}<template v-if="CDN_AREA[d.area]"> · {{ CDN_AREA[d.area] }}</template></div></td>
                <td class="nowrap"><span class="sdot" :class="cdnStatus(d.status)[0]"></span>{{ cdnStatus(d.status)[1] }}<div class="small st-crit-text" v-if="d.disabled">被云平台关闭（{{ d.disabled }}）</div></td>
                <td class="mono small cdn-cname" data-label="CNAME">{{ d.cname || '—' }}</td>
                <td class="small" data-label="源站">{{ d.origins.join('、') || '—' }}</td>
                <td class="nowrap" data-label="HTTPS"><template v-if="d.https"><span class="sdot good"></span>已开启<div class="small tertiary" v-if="d.certExpires">证书 {{ expiresText(d.certExpires) }} 到期</div></template>
                  <span class="tertiary" v-else>未开启</span></td>
                <td class="site-ops nowrap">
                  <button class="link small" @click="openCache(d, 'purge')" :disabled="planning || d.status !== 'online'">刷新缓存</button>
                  <button class="link small" @click="openCache(d, 'prefetch')" :disabled="planning || d.status !== 'online'">预热</button>
                  <button class="link small" v-if="d.provider === 'tencent'" @click="openHTTPS(d)" :disabled="planning">HTTPS</button>
                  <button class="link small" :class="{destructive: d.status === 'online'}" v-if="d.status === 'online' || d.status === 'offline'" @click="toggle(d)" :disabled="planning">{{ d.status === 'online' ? '停用' : '启用' }}</button>
                  <button class="link small" @click="ask(d)"><ui-icon name="sparkles"></ui-icon></button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>

    <!-- Refreshing or prefetching -->
    <div class="sheet-mask" v-if="cache.open" @click.self="cache.open = false">
      <div class="sheet" role="dialog" :aria-label="cache.op === 'purge' ? '刷新缓存' : '预热'">
        <h2>{{ cache.op === 'purge' ? '刷新缓存' : '预热' }}：{{ cache.item.domain }}</h2>
        <p v-if="cache.op === 'purge'">节点丢掉旧的缓存，下次访问时从源站取新的。不中断访问。</p>
        <p v-else>提前把文件缓存到节点，第一批访客就不用等回源。会从源站拉一次，产生回源流量。</p>
        <div class="group">
          <div class="row form" v-if="cache.op === 'purge'"><span class="k">刷新什么</span><span class="v"><span class="segmented">
            <button :class="{on: !cache.dir}" @click="cache.dir = false">指定网址</button><button :class="{on: cache.dir}" @click="cache.dir = true">整个目录</button></span></span></div>
          <div class="row stack"><textarea v-model="cache.text" rows="5" :placeholder="cache.dir ? '每行一个目录，如 /images/ 或 https://' + cache.item.domain + '/static/' : '每行一个，如 /app.js 或 https://' + cache.item.domain + '/index.html'" aria-label="网址"></textarea>
            <span class="small tertiary">可以只写路径（/ 开头），会自动加上 https://{{ cache.item.domain }}</span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="cache.open = false">取消</button>
          <button class="primary" @click="submitCache" :disabled="planning || !cache.text.trim()">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- HTTPS (Tencent) -->
    <div class="sheet-mask" v-if="https.open" @click.self="https.open = false">
      <div class="sheet" role="dialog" aria-label="HTTPS">
        <h2>HTTPS：{{ https.item.domain }}</h2>
        <p>选一张包含这个域名的证书（来自腾讯云 SSL 证书），或者申请一张免费证书。腾讯云 CDN 的 HTTPS 请求按量计费。</p>
        <div class="group">
          <label class="row check" v-for="c in certsFor(https.item)" :key="c.id"><input type="radio" v-model="https.choice" :value="c.id">
            <span class="grow">{{ c.names.join('、') }}<span class="small tertiary block">{{ c.id }} · {{ expiresText(c.expires) }} 到期<template v-if="c.id === https.item.certId"> · 正在用</template></span></span></label>
          <label class="row check"><input type="radio" v-model="https.choice" value="new">
            <span class="grow">申请免费证书<span class="small tertiary block">域名的解析要在这个腾讯云账号的 DNSPod 里；一般几分钟签发，有效期 3 个月，到期前要重新申请</span></span></label>
          <label class="row check" v-if="https.item.https"><input type="radio" v-model="https.choice" value="off">
            <span class="grow">关闭 HTTPS<span class="small tertiary block">https:// 会打不开</span></span></label>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="https.open = false">取消</button>
          <button class="primary" @click="submitHTTPS" :disabled="planning || (https.choice === https.item.certId && https.item.https)">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效；能撤销的执行后可以撤销。</p>
        <plan-card :plan="plan" :server-name="CLOUD_NAMES[(https.item || cache.item || {}).provider] || 'CDN'" @done="planDone"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};


// 监控: every website opened once a minute, every server sampled every two,
// and what went wrong in the last week. Alerts go to 待处理 and the webhook.
const INCIDENT_KIND = { site: '网站打不开', server: '服务器连不上', disk: '磁盘快满', mem: '内存快用完', cpu: 'CPU 过高' };
const MonitorPage = {
  // cloud: a Tencent Cloud or 阿里云 key is set, so their alarms show too.
  props: { active: Boolean, cloud: Boolean },
  emits: ['server', 'ask', 'settings'],
  setup(props, { emit }) {
    const v = ref(null), loading = ref(false), error = ref(''), checking = ref(false);
    // What the clouds' own monitoring (云监控) raised in the last week.
    const alarms = ref(null), aLoading = ref(false), aError = ref(''), allAlarms = ref(false);
    let aSeq = 0;
    async function loadAlarms(force) {
      if (!props.cloud) return;
      const n = ++aSeq;
      aLoading.value = true; aError.value = '';
      try {
        const d = await pageGet('/api/cloud/alarms', { force: force === true, fresh: d => { if (n === aSeq) alarms.value = d; } });
        if (n === aSeq) alarms.value = d;
      } catch (e) { if (n === aSeq) aError.value = e.message; }
      finally { if (n === aSeq) aLoading.value = false; }
    }
    const alarmList = computed(() => {
      const list = (alarms.value && alarms.value.alarms) || [];
      return allAlarms.value ? list : list.filter(x => x.active).concat(list.filter(x => !x.active).slice(0, 5));
    });
    const alarmActive = computed(() => ((alarms.value && alarms.value.alarms) || []).filter(x => x.active).length);
    function askAlarm(x) {
      emit('ask', `${CLOUD_NAMES[x.provider]}云监控告警：${x.object}，${x.what}（${x.active ? '还没恢复' : '已恢复'}）。帮我查一下原因，需要处理的话给我一份清单。`);
    }
    const hist = reactive({ open: false, site: null, hours: 24, points: [], loading: false });
    const form = reactive({ open: false, saving: false, error: '' });
    let timer = null;
    async function load() {
      loading.value = true; error.value = '';
      try { v.value = await api('GET', '/api/monitor'); }
      catch (e) { error.value = e.message; } finally { loading.value = false; }
    }
    async function checkNow() {
      checking.value = true;
      try { v.value = await api('POST', '/api/monitor/check'); notify('已检查一遍'); }
      catch (e) { notify(e.message, 'error'); } finally { checking.value = false; }
    }
    watch(() => props.active, on => {
      clearInterval(timer);
      if (on) { load(); loadAlarms(); timer = setInterval(load, 60000); }
    }, { immediate: true });
    watch(() => props.cloud, on => { alarms.value = null; if (on && props.active) loadAlarms(); });
    onUnmounted(() => clearInterval(timer));

    const sites = computed(() => (v.value && v.value.sites) || []);
    const down = computed(() => sites.value.filter(s => s.up === false).length);
    const servers = computed(() => (v.value && v.value.servers) || []);
    const incidents = computed(() => (v.value && v.value.incidents) || []);
    const bars = s => {
      const top = Math.max(200, ...s.recent);
      return s.recent.map(ms => ms < 0 ? { cls: 'fail', h: '100%' } : { cls: '', h: Math.max(18, Math.round(ms * 100 / top)) + '%' });
    };
    const uptimeText = s => s.uptime == null ? '—' : s.uptime.toFixed(s.uptime === 100 ? 0 : 2) + '%';
    const uptimeLevel = s => s.uptime == null ? '' : s.uptime < 95 ? 'crit' : s.uptime < 99.5 ? 'warn' : '';
    const lastedText = in_ => {
      const a = new Date(in_.startedAt), b = in_.endedAt ? new Date(in_.endedAt) : new Date();
      const m = Math.round((b - a) / 60000);
      return m < 2 ? '约 1 分钟' : m < 60 ? `约 ${m} 分钟` : m < 2880 ? `约 ${(m / 60).toFixed(1)} 小时` : `约 ${Math.round(m / 1440)} 天`;
    };
    const when = t => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    const rate = b => fmtBytes(b) + '/s';

    async function openHistory(s) {
      Object.assign(hist, { open: true, site: s, points: [] });
      await loadHistory();
    }
    let histSeq = 0;
    async function loadHistory() {
      const n = ++histSeq;
      hist.loading = true;
      try {
        const r = await api('GET', `/api/monitor/site?url=${encodeURIComponent(hist.site.url)}&hours=${hist.hours}`);
        if (n === histSeq) hist.points = r;
      } catch (e) { if (n === histSeq) notify(e.message, 'error'); } finally { if (n === histSeq) hist.loading = false; }
    }
    watch(() => hist.hours, () => { if (hist.open) loadHistory(); });
    const histMain = computed(() => hist.points.map(p => ({ t: p.t, v: p.n > p.fails ? p.ms : 0 })));
    const histMore = computed(() => [{ label: '失败', points: hist.points.map(p => ({ t: p.t, v: p.fails })), format: n => n + ' 次' }]);
    const histFails = computed(() => hist.points.reduce((n, p) => n + p.fails, 0));
    const histChecks = computed(() => hist.points.reduce((n, p) => n + p.n, 0));

    function ask(s) {
      emit('ask', `网站 ${s.name}（${s.url}）现在打不开：${s.error || '没有响应'}。帮我排查是什么原因：DNS、EdgeOne、服务器、Nginx 还是应用，能修的话给我一份清单。`);
    }
    function openSettings() {
      loadStatusPage();
      const st = v.value.settings;
      Object.assign(form, { open: true, saving: false, error: '', enabled: st.enabled, auto: st.auto, servers: st.servers,
        extra: st.extra.join('\n'), skip: st.skip.join('\n'), diskPct: st.diskPct, memPct: st.memPct, cpuPct: st.cpuPct, email: st.email || '' });
    }
    async function saveSettings() {
      form.saving = true; form.error = '';
      const lines = t => t.split(/[\n,，\s]+/).map(x => x.trim()).filter(Boolean);
      try {
        await api('PUT', '/api/monitor/settings', { enabled: form.enabled, auto: form.auto, servers: form.servers, extra: lines(form.extra), skip: lines(form.skip),
          diskPct: +form.diskPct, memPct: +form.memPct, cpuPct: +form.cpuPct, email: form.email.trim() });
        form.open = false;
        await checkNow();
      } catch (e) { form.error = e.message; } finally { form.saving = false; }
    }
    // 公开状态页：给一个链接，别人不登录也能看站点在线情况（服务器名会脱敏）
    const sp = ref({ enabled: false, token: '' });
    const spBusy = ref(false);
    async function loadStatusPage() {
      try { sp.value = await api('GET', '/api/statuspage'); } catch (e) { /* keep defaults */ }
    }
    async function saveStatusPage(enabled, regenerate) {
      spBusy.value = true;
      try {
        sp.value = await api('PUT', '/api/statuspage', { enabled: !!enabled, regenerate: !!regenerate });
        notify(regenerate ? '已重新生成链接，旧链接失效' : (enabled ? '状态页已开启' : '状态页已关闭'));
      } catch (e) { notify(e.message, 'error'); } finally { spBusy.value = false; }
    }
    const statusURL = () => sp.value.token ? location.origin + '/status/' + sp.value.token : '';
    async function copyStatusURL() {
      const u = statusURL();
      if (!u) return;
      try { await navigator.clipboard.writeText(u); notify('链接已复制'); } catch (e) { notify(u); }
    }
    function skipSite(s) {
      const st = v.value.settings;
      api('PUT', '/api/monitor/settings', { ...st, skip: [...st.skip, s.url], extra: st.extra.filter(x => x !== s.url) })
        .then(() => { notify('不再监控 ' + s.name); return api('POST', '/api/monitor/check'); })
        .then(() => api('GET', '/api/monitor')).then(r => { v.value = r; }).catch(e => notify(e.message, 'error'));
    }
    return { v, loading, error, checking, hist, form, sites, down, servers, incidents, bars, uptimeText, uptimeLevel, lastedText, when, rate,
      checkNow, load, openHistory, histMain, histMore, histFails, histChecks, ask, openSettings, saveSettings, skipSite, INCIDENT_KIND, fmtBytes,
      alarms, aLoading, aError, allAlarms, loadAlarms, alarmList, alarmActive, askAlarm, CLOUD_NAMES,
      sp, spBusy, loadStatusPage, saveStatusPage, statusURL, copyStatusURL };
  },
  template: `
  <div class="monitor-page">
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
    <div class="notice" v-if="loading && !v"><span class="spinner"></span>正在读取……</div>
    <template v-if="v">
      <div class="group" v-if="!v.settings.enabled">
        <div class="row"><ui-icon name="info" class="lg" style="color: var(--accent)"></ui-icon>
          <div class="grow">监控已关闭。打开后每分钟检查一次网站能不能打开，每两分钟看一次服务器，出问题马上提醒。</div>
          <button class="primary" @click="openSettings">打开</button></div>
      </div>
      <div class="stat-bar">
        <span class="mon-summary"><span class="sdot" :class="down ? 'crit' : sites.length ? 'good' : 'off'"></span>
          <b v-if="down">{{ down }} 个网站打不开</b><template v-else-if="sites.length">{{ sites.length }} 个网站都正常</template><template v-else>还没有要监控的网站</template></span>
        <span class="small tertiary">每分钟检查一次 · 出问题会提醒到「待处理」{{ v.mail && v.settings.email ? '、邮件' : '' }}和推送</span>
        <span class="grow"></span>
        <button class="plain" @click="openSettings"><ui-icon name="gear"></ui-icon>设置</button>
        <button @click="checkNow" :disabled="checking"><ui-icon name="refresh"></ui-icon>{{ checking ? '正在检查……' : '立即检查' }}</button>
      </div>

      <div class="group-title">网站</div>
      <div class="group">
        <div class="row secondary" v-if="!sites.length">{{ v.listed ? '没有找到网站。在「设置」里手动添加要监控的地址，或者在服务器上用 1Panel 建站。' : '正在整理要监控的网站，一分钟内出结果……' }}</div>
        <div class="table-wrap" v-else>
          <table class="table mon-table">
            <thead><tr><th>网站</th><th>现在</th><th class="num">响应</th><th class="num">24 小时可用率</th><th>最近一小时</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
            <tbody>
              <tr v-for="s in sites" :key="s.url">
                <td><div class="site-name">{{ s.name }}</div><div class="small tertiary ellipsis">{{ s.source }}</div></td>
                <td><template v-if="s.up == null"><span class="sdot off"></span><span class="tertiary">还没检查</span></template>
                  <template v-else-if="s.up"><span class="sdot good"></span>正常</template>
                  <template v-else><span class="sdot crit"></span><span class="st-crit-text">打不开</span><div class="small secondary">{{ s.error }}<span v-if="s.since"> · {{ when(s.since) }} 起</span></div></template></td>
                <td class="num nowrap">{{ s.up ? s.ms + ' ms' : '—' }}</td>
                <td class="num nowrap" :class="uptimeLevel(s) ? 'st-' + uptimeLevel(s) + '-text' : ''">{{ uptimeText(s) }}</td>
                <td><div class="mon-bars" :title="'最近 ' + s.recent.length + ' 次检查'"><span v-for="(b, i) in bars(s)" :key="i" :class="b.cls" :style="{ height: b.h }"></span></div></td>
                <td class="site-ops nowrap">
                  <button class="link small" v-if="s.up === false" @click="ask(s)">让 AI 排查</button>
                  <button class="link small" @click="openHistory(s)">历史</button>
                  <button class="link small tertiary" v-if="s.source !== '手动添加'" @click="skipSite(s)" :title="'不再监控 ' + s.name">忽略</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <template v-if="servers.length">
        <div class="group-title">服务器<span class="tertiary small"> · 每两分钟一次{{ v.settings.servers ? '' : '（已关闭）' }}</span></div>
        <div class="group">
          <div class="row mon-server" v-for="s in servers" :key="s.id" @click="$emit('server', s.id)">
            <div class="mon-server-name"><span class="sdot" :class="s.down ? 'crit' : s.problems.length ? 'warn' : s.latest ? 'good' : 'off'"></span>{{ s.name }}
              <div class="small tertiary" v-if="!s.sampled">通过自动化助手连接，不采样</div>
              <div class="small st-crit-text" v-else-if="s.down">连不上 · {{ when(s.since) }} 起</div>
              <div class="small st-warn-text" v-else-if="s.problems.length">{{ s.problems[0] }}</div>
              <div class="small tertiary" v-else-if="s.latest">{{ when(s.latest.at) }}</div>
              <div class="small tertiary" v-else>等待第一次采样</div></div>
            <template v-if="s.latest && !s.down">
              <div class="mon-metric" v-for="k in [['CPU', s.latest.cpu], ['内存', s.latest.mem], ['磁盘', s.latest.disk]]" :key="k[0]">
                <div class="small"><span class="secondary">{{ k[0] }}</span> <b class="num">{{ Math.round(k[1]) }}%</b></div>
                <div class="meter" :class="k[1] >= 90 ? 'crit' : k[1] >= 80 ? 'warn' : ''"><div :style="{ width: Math.min(100, k[1]) + '%' }"></div></div></div>
              <div class="mon-metric small"><span class="secondary">网络</span><div class="num">↓ {{ rate(s.latest.rx) }}</div><div class="num">↑ {{ rate(s.latest.tx) }}</div></div>
            </template>
            <span class="grow" v-else></span>
          </div>
        </div>
      </template>

      <div class="group-title">最近 7 天的故障</div>
      <div class="group">
        <div class="row secondary" v-if="!incidents.length">没有故障</div>
        <div class="row" v-for="x in incidents" :key="x.id">
          <span class="sdot" :class="x.endedAt ? 'off' : (x.kind === 'site' || x.kind === 'server') ? 'crit' : 'warn'"></span>
          <div class="grow"><div>{{ INCIDENT_KIND[x.kind] || x.kind }}：{{ x.name }}</div><div class="small secondary">{{ x.reason }}</div></div>
          <div class="small nowrap" style="text-align: right"><div>{{ when(x.startedAt) }}</div>
            <div :class="x.endedAt ? 'tertiary' : 'st-crit-text'">{{ x.endedAt ? '持续 ' + lastedText(x) : '还没恢复 · ' + lastedText(x) }}</div></div>
        </div>
      </div>
    </template>

    <!-- The clouds' own monitoring -->
    <template v-if="cloud">
      <div class="group-title group-title-row">云监控告警<span class="tertiary small">腾讯云、阿里云云监控最近 7 天</span><fresh-note :data="alarms"></fresh-note><span class="grow"></span>
        <span class="spinner inline" v-if="aLoading"></span>
        <button class="plain icon-only" @click="loadAlarms(true)" :disabled="aLoading" title="刷新" aria-label="刷新云监控告警"><ui-icon name="refresh"></ui-icon></button></div>
      <div class="notice" v-if="aError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ aError }}</div>
      <div class="notice" v-for="e in (alarms && alarms.errors) || []" :key="e"><ui-icon name="warn" class="st-warn"></ui-icon>{{ e }}</div>
      <div class="group" v-if="alarms">
        <div class="row secondary" v-if="!alarms.alarms.length">最近 7 天云监控没有告警。没有在云控制台配置告警策略的话这里也是空的。</div>
        <div class="row" v-for="x in alarmList" :key="x.key">
          <span class="sdot" :class="x.active && x.level !== 'info' ? x.level : 'off'"></span>
          <div class="grow"><div>{{ x.object }}<span class="small secondary"> · {{ x.what }}</span></div>
            <div class="small tertiary">{{ CLOUD_NAMES[x.provider] }}<template v-if="x.policy"> · {{ x.policy }}</template></div></div>
          <div class="small nowrap" style="text-align: right"><div>{{ when(x.first) }}</div>
            <div :class="x.active && x.level !== 'info' ? 'st-' + x.level + '-text' : 'tertiary'">{{ x.active ? '还没恢复' : '已恢复' }}</div></div>
          <button class="plain icon-only" @click="askAlarm(x)" title="让 AI 查原因" aria-label="让 AI 查原因"><ui-icon name="sparkles"></ui-icon></button>
        </div>
      </div>
      <div class="acct-more" v-if="alarms && alarms.alarms.length > alarmList.length || allAlarms">
        <button class="link small" @click="allAlarms = !allAlarms">{{ allAlarms ? '只看没恢复的和最近 5 条' : '查看全部 ' + alarms.alarms.length + ' 条' }}</button></div>
    </template>

    <!-- A website's history -->
    <div class="sheet-mask" v-if="hist.open" @click.self="hist.open = false">
      <div class="sheet mon-history" role="dialog" aria-label="网站历史">
        <h2>{{ hist.site.name }}</h2>
        <p class="small secondary">{{ hist.site.url }} · 每分钟检查一次；图上是响应时间，失败的次数在提示里。</p>
        <span class="segmented small"><button :class="{on: hist.hours === 24}" @click="hist.hours = 24">24 小时</button><button :class="{on: hist.hours === 168}" @click="hist.hours = 168">7 天</button></span>
        <div class="notice" v-if="hist.loading && !hist.points.length"><span class="spinner"></span>正在读取……</div>
        <template v-else>
          <p class="small">{{ histChecks }} 次检查，{{ histFails }} 次失败</p>
          <div class="mon-strip" aria-label="可用性，红色是有失败的时段"><span v-for="p in hist.points" :key="p.t" :class="p.fails ? 'fail' : p.n ? '' : 'none'"
            :title="new Date(p.t * 1000).toLocaleString('zh-CN', { hour12: false }) + (p.fails ? ' · 失败 ' + p.fails + ' 次' : ' · 正常')"></span></div>
          <line-chart v-if="histMain.length > 1" :points="histMain" :more="histMore" label="响应时间" :format="n => Math.round(n) + ' ms'" :span="hist.hours"></line-chart>
          <div class="home-empty" v-else>数据还不够画图，过几分钟再看</div>
        </template>
        <div class="sheet-actions"><button @click="hist.open = false">关闭</button></div>
      </div>
    </div>

    <!-- Settings -->
    <div class="sheet-mask" v-if="form.open" @click.self="form.open = false">
      <div class="sheet" role="dialog" aria-label="监控设置">
        <h2>监控设置</h2>
        <div class="group">
          <label class="row"><span class="grow">打开监控</span><input type="checkbox" v-model="form.enabled"></label>
          <label class="row"><span class="grow">自动监控认识的网站<span class="small secondary block">1Panel 上运行中的网站，和其他服务器 Nginx 配置里的域名</span></span><input type="checkbox" v-model="form.auto"></label>
          <label class="row"><span class="grow">采样服务器的 CPU、内存和磁盘<span class="small secondary block">通过 SSH，连接会保持，不会每次都登录</span></span><input type="checkbox" v-model="form.servers"></label>
        </div>
        <div class="group-title">再监控这些地址（一行一个）</div>
        <div class="group"><div class="row"><textarea v-model="form.extra" rows="3" placeholder="https://example.com/health" aria-label="要监控的地址" class="grow"></textarea></div></div>
        <div class="group-title">不监控这些地址</div>
        <div class="group"><div class="row"><textarea v-model="form.skip" rows="2" placeholder="https://test.example.com" aria-label="不监控的地址" class="grow"></textarea></div></div>
        <div class="group-title">什么时候提醒</div>
        <div class="group">
          <div class="row form"><span class="k">磁盘用到</span><span class="v"><input type="number" min="50" max="100" v-model="form.diskPct" aria-label="磁盘提醒线"> %</span></div>
          <div class="row form"><span class="k">内存连续 6 分钟</span><span class="v"><input type="number" min="50" max="100" v-model="form.memPct" aria-label="内存提醒线"> %</span></div>
          <div class="row form"><span class="k">CPU 连续 10 分钟</span><span class="v"><input type="number" min="50" max="100" v-model="form.cpuPct" aria-label="CPU 提醒线"> %</span></div>
          <div class="row form"><span class="k">同时发邮件到</span><span class="v"><input v-model="form.email" placeholder="可以不填" aria-label="提醒邮箱" autocomplete="email"></span></div>
          <div class="row small secondary" v-if="!v.mail">发邮件要先设置发信邮箱（SMTP），在 Web 版的「设置 → 账号」里。</div>
          <div class="row small secondary">网站连续两次打不开、服务器连续三次连不上也会提醒，恢复后再说一声。推送地址（企业微信、钉钉、飞书、Server酱）在「待处理 → 提醒和日报」里设置。</div>
        </div>
        <div class="group-title group-title-row">公开状态页<span class="tertiary small">不登录也能看的只读页面</span></div>
        <div class="group">
          <label class="row"><span class="grow">开启公开状态页<span class="small secondary block">任何人拿到链接都能看网站和服务器是否正常；服务器名会脱敏成「服务器 A/B」</span></span>
            <input type="checkbox" :checked="sp.enabled" :disabled="spBusy" @change="saveStatusPage($event.target.checked)"></label>
          <div class="row" v-if="sp.enabled && sp.token">
            <span class="grow small mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ statusURL() }}</span>
            <button class="plain small" @click="copyStatusURL">复制链接</button>
            <button class="plain small" :disabled="spBusy" @click="saveStatusPage(true, true)">重新生成</button>
          </div>
        </div>
        <div class="notice" v-if="form.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ form.error }}</div>
        <div class="sheet-actions"><button @click="form.open = false">取消</button>
          <button class="primary" @click="saveSettings" :disabled="form.saving">{{ form.saving ? '正在保存……' : '保存' }}</button></div>
      </div>
    </div>
  </div>`,
};

// 待处理: checklists waiting for the user, alerts and daily reports, and
// every checklist so far.
const INBOX_VIEWS = [{ id: 'todo', text: '等你确认' }, { id: 'notices', text: '提醒和日报' }, { id: 'plans', text: '全部清单' }];
const InboxPage = {
  props: { active: Boolean, servers: { type: Array, default: () => [] }, focus: Object },
  emits: ['unread', 'changed'],
  setup(props, { emit }) {
    const view = ref(pref('miao.inboxView', 'todo'));
    watch(view, v => setPref('miao.inboxView', v));
    const plans = ref(null), error = ref('');
    async function load() {
      try { plans.value = await api('GET', '/api/plans'); error.value = ''; }
      catch (e) { error.value = e.message; }
    }
    watch(() => props.active, v => { if (v) load(); }, { immediate: true });
    watch(() => props.focus, f => { if (f && f.view) view.value = f.view; });
    const waiting = computed(() => (plans.value || []).filter(p => p.status === 'proposed'));
    const serverName = pl => planPlace(pl, props.servers);
    const fmt = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const done = () => { load(); emit('changed'); };
    async function clearAll() {
      if (!confirm('删除所有还没执行的清单？已执行的记录不受影响。')) return;
      try {
        const r = await api('POST', '/api/plans/clear', { status: 'proposed' });
        notify('已删除 ' + (r.deleted || 0) + ' 份清单');
        load(); emit('changed');
      } catch (e) { notify(e.message, 'error'); }
    }
    const tick = ref(0); // the refresh button reads the reminders again too
    const refresh = () => { load(); tick.value++; emit('changed'); };
    return { INBOX_VIEWS, view, plans, error, waiting, serverName, fmt, done, clearAll, load, tick, refresh };
  },
  template: `
  <div class="inbox">
    <div class="inbox-bar">
      <span class="segmented" role="tablist" aria-label="待处理">
        <button v-for="v in INBOX_VIEWS" :key="v.id" role="tab" :aria-selected="view === v.id" :class="{ on: view === v.id }" @click="view = v.id">{{ v.text }}<span class="side-count" v-if="v.id === 'todo' && waiting.length"> {{ waiting.length }}</span></button>
      </span>
      <span class="grow"></span>
      <button class="plain" v-if="waiting.length" @click="clearAll" title="删除所有还没执行的清单"><ui-icon name="trash"></ui-icon>清理未执行</button>
      <button class="plain" @click="refresh"><ui-icon name="refresh"></ui-icon>刷新</button>
    </div>
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
    <template v-if="view === 'todo'">
      <p class="small secondary inbox-lead">AI 和各个页面生成、还没有执行的清单。勾选后执行，执行后可以撤销；不需要的可以不管它。</p>
      <plan-card v-for="pl in waiting" :key="pl.id" :plan="pl" :server-name="serverName(pl) + ' · ' + fmt(pl.createdAt)" @done="done" @deleted="load"></plan-card>
      <div class="group" v-if="plans && !waiting.length"><div class="row secondary"><span class="sdot good"></span>没有等你确认的清单。</div></div>
    </template>
    <notice-page v-if="view === 'notices'" :key="tick" :active="active && view === 'notices'" @unread="n => $emit('unread', n)"></notice-page>
    <template v-if="view === 'plans'">
      <p class="small secondary inbox-lead">所有清单都在这里，可以随时回来执行或撤销。</p>
      <plan-card v-for="pl in plans || []" :key="pl.id" :plan="pl" :server-name="serverName(pl) + ' · ' + fmt(pl.createdAt)" @done="done" @deleted="load"></plan-card>
      <div class="group" v-if="plans && !plans.length"><div class="row secondary">还没有清单。在「AI 助手」里说出你想做什么，AI 会把修改方案整理成清单。</div></div>
    </template>
  </div>`,
};

// 网站: the sites on each 1Panel server, and one site's domains, HTTPS,
// reverse proxies, rewrite rules, config file and logs. Every change is
// a checklist, confirmed first and undoable.
// The panels whose websites Miao Panel manages.
const PANELS = ['1panel', 'bt'];
const SITE_TYPES = { static: '静态网站', proxy: '反向代理', deployment: '一键部署', runtime: '运行环境', subsite: '子网站', stream: 'TCP/UDP 代理',
  php: 'PHP 网站', node: 'Node 项目', java: 'Java 项目', go: 'Go 项目', python: 'Python 项目' };
const HTTP_MODES = [
  { id: 'HTTPAlso', text: 'HTTP 和 HTTPS 都能访问', hint: '网站在 EdgeOne 后面、EdgeOne 用 HTTP 回源时选这个' },
  { id: 'HTTPToHTTPS', text: 'HTTP 自动跳转到 HTTPS', hint: '最常用：访客输入 http:// 也会进入 https://' },
  { id: 'HTTPSOnly', text: '只能用 HTTPS', hint: 'http:// 直接打不开' },
];
const REWRITE_TEMPLATES = ['default', 'wordpress', 'wp2', 'thinkphp', 'laravel5', 'yii2', 'typecho', 'typecho2', 'zblog', 'emlog', 'discuz', 'discuzx',
  'discuzx2', 'discuzx3', 'dedecms', 'phpcms', 'phpwind', 'ecshop', 'shopex', 'shopwind', 'niushop', 'crmeb', 'maccms', 'seacms', 'empirecms', 'edusoho',
  'sablog', 'dbshop', 'dabr', 'drupal', 'mvc'];
const SITE_SECTIONS = [{ id: 'overview', text: '概览' }, { id: 'domains', text: '域名' }, { id: 'https', text: 'HTTPS' }, { id: 'proxy', text: '反向代理' },
  { id: 'rewrite', text: '伪静态' }, { id: 'conf', text: '配置文件' }, { id: 'logs', text: '日志' }, { id: 'backups', text: '备份' }, { id: 'cache', text: 'EdgeOne 缓存' }];
const BACKUP_KEEP = [3, 7, 14, 30];
const siteMemo = new Map(); // "server/site" → detail, shown at once when coming back
const certLeft = d => d == null ? '' : d > 0 ? `剩 ${d} 天` : d === 0 ? '今天到期' : '已过期';
const certLevel = d => d == null ? 'off' : d < 0 ? 'crit' : d <= 15 ? 'warn' : 'good';


const SitePage = {
  // server: only that server's sites, for its workbench.
  props: { servers: { type: Array, default: () => [] }, active: Boolean, request: Object, server: { type: Number, default: 0 } },
  emits: ['ask', 'server', 'context'],
  setup(props, { emit }) {
    const list = ref(null), loading = ref(false), error = ref('');
    const serverFilter = ref(pref('miao.siteServer', ''));
    watch(serverFilter, v => setPref('miao.siteServer', v));
    const q = ref('');
    const open = ref(null); // { serverId, siteId }
    const detail = ref(null), dLoading = ref(false), dError = ref('');
    const section = ref('overview');
    const plan = ref(null), planning = ref(false), formError = ref('');
    let seq = 0;

    async function loadList(force) {
      loading.value = true; error.value = '';
      try {
        list.value = await pageGet('/api/websites' + (props.server ? '?server=' + props.server : ''), {
          force: force === true, fresh: d => { list.value = d; },
        });
      } catch (e) { error.value = e.message; } finally { loading.value = false; }
    }
    watch(() => props.active, v => { if (v) { loadList(); if (open.value) loadDetail(); } }, { immediate: true });

    const panels = computed(() => list.value ? list.value.servers : []);
    const shownServers = computed(() => {
      const k = q.value.trim().toLowerCase();
      return panels.value.filter(s => props.server || !serverFilter.value || String(s.id) === serverFilter.value).map(s => ({
        ...s, shown: s.sites.filter(x => !k || [x.domain, x.remark || '', x.alias, x.app || '', x.runtime || ''].some(v => v.toLowerCase().includes(k))),
      }));
    });
    const total = computed(() => panels.value.reduce((n, s) => n + s.sites.length, 0));
    // New sites can be made on 1Panel only.
    const usable = computed(() => panels.value.filter(s => !s.noPanel && !s.error && s.panel !== 'bt'));
    const panelName = p => p === 'bt' ? '宝塔' : '1Panel';
    const isBT = computed(() => !!(detail.value && detail.value.panel === 'bt'));

    function openSite(serverId, siteId, sec) {
      open.value = { serverId, siteId };
      section.value = sec || 'overview';
      // What was being edited belongs to the site left behind.
      Object.assign(rw, { content: '', base: '', hash: '' });
      Object.assign(conf, { content: '', base: '', hash: '' });
      Object.assign(domainForm, { domain: '', port: 80 });
      Object.assign(log, { text: '', path: '', error: '' });
      Object.assign(bk, { data: null, error: '' });
      sched.open = false;
      const memo = siteMemo.get(serverId + '/' + siteId);
      detail.value = memo || null;
      if (memo) fill(memo);
      loadDetail();
    }
    function back() { open.value = null; detail.value = null; loadList(); }
    async function loadDetail(force) {
      const o = open.value;
      if (!o) return;
      const n = ++seq;
      dLoading.value = true; dError.value = '';
      const show = d => {
        siteMemo.set(o.serverId + '/' + o.siteId, d);
        detail.value = d; fill(d);
      };
      try {
        const d = await pageGet(`/api/servers/${o.serverId}/websites/${o.siteId}`, {
          force: force === true, fresh: d => { if (n === seq) show(d); },
        });
        if (n !== seq) return;
        show(d);
        if (section.value === 'logs') loadLog();
        if (section.value === 'backups') loadBackups();
      } catch (e) { if (n === seq) dError.value = e.message; }
      finally { if (n === seq) dLoading.value = false; }
    }

    // The forms start from what the site has now.
    const httpsForm = reactive({ enabled: false, cert: '', mode: 'HTTPAlso', hsts: false, http3: false });
    const domainForm = reactive({ domain: '', port: 80 });
    const rw = reactive({ content: '', base: '', hash: '', template: 'default', name: '' });
    const conf = reactive({ content: '', base: '', hash: '', path: '' });
    function fill(d) {
      Object.assign(httpsForm, { enabled: d.https.enable, cert: d.https.cert || (d.certs[0] && d.certs[0].domain) || '', mode: d.https.mode || 'HTTPAlso',
        hsts: d.https.hsts, http3: d.https.http3 });
      // Text being edited is kept when the file itself has not changed.
      if (rw.hash !== d.rewriteHash || rw.content === rw.base) Object.assign(rw, { content: d.rewrite, base: d.rewrite, hash: d.rewriteHash });
      rw.name = d.rewriteName || 'default';
      if (!REWRITE_TEMPLATES.includes(rw.template)) rw.template = 'default';
      if (conf.hash !== d.confHash || conf.content === conf.base) Object.assign(conf, { content: d.conf, base: d.conf, hash: d.confHash });
      conf.path = d.confPath;
    }

    const site = computed(() => detail.value && detail.value.site);
    const sections = computed(() => SITE_SECTIONS.filter(s => s.id !== 'cache' || (detail.value && detail.value.edgeone)).filter(s =>
      !(site.value && site.value.type === 'stream' && ['proxy', 'rewrite'].includes(s.id))));
    watch(section, v => { if (v === 'logs' && !log.text) loadLog(); if (v === 'backups') loadBackups(); });

    async function propose(body) {
      planning.value = true; formError.value = '';
      try {
        const o = open.value || {};
        plan.value = await api('POST', '/api/websites/plan', { serverId: o.serverId, site: site.value ? site.value.domain : '', ...body });
        proxyEd.open = false; certForm.open = false; createForm.open = false;
        return true;
      } catch (e) {
        if (proxyEd.open || certForm.open || createForm.open) formError.value = e.message; else notify(e.message, 'error');
        return false;
      } finally { planning.value = false; }
    }
    function planDone() { if (open.value) loadDetail(); loadList(); }
    async function closePlan() {
      const p = plan.value;
      plan.value = null;
      if (!p) return;
      for (let i = 0; i < 200; i++) {
        await new Promise(r => setTimeout(r, 3000));
        try {
          const now = await api('GET', `/api/plans/${p.id}`);
          if (now.status === 'running') continue;
          planDone();
        } catch { /* checked again next time */ }
        return;
      }
    }
    const planServerName = computed(() => {
      if (plan.value && plan.value.serverId === 0) return planPlace(plan.value);
      return detail.value ? detail.value.serverName : ((props.servers.find(s => s.id === createForm.serverId) || {}).name || '');
    });

    // Status and removal.
    const setRunning = run => propose({ op: run ? 'start' : 'stop' });
    function removeSite() {
      if (!confirm(`确定要删除网站 ${site.value.domain} 吗？会先生成一份清单：删除前在 1Panel 里备份网站目录和配置，网站用的应用和数据库保留。删除后不能一键撤销。`)) return;
      propose({ op: 'delete' });
    }
    function ask() {
      const d = detail.value;
      emit('ask', `帮我检查一下服务器「${d.serverName}」上的网站 ${d.site.domain}：配置、HTTPS 证书、反向代理和最近的错误日志有没有问题，需要修改的话给我一份清单。`);
    }

    // Domains.
    const addDomain = () => propose({ op: 'domain_add', domain: domainForm.domain.trim(), port: Number(domainForm.port) || 80 });
    const removeDomain = d => propose({ op: 'domain_remove', domain: d.domain, port: d.port });

    // HTTPS.
    const certOptions = computed(() => detail.value ? detail.value.certs.filter(c => c.ready) : []);
    const httpsChanged = computed(() => {
      const h = detail.value && detail.value.https;
      if (!h) return false;
      if (!httpsForm.enabled) return h.enable;
      if (isBT.value) return h.enable && httpsForm.mode !== (h.mode || 'HTTPAlso');
      return !h.enable || httpsForm.cert !== h.cert || httpsForm.mode !== (h.mode || 'HTTPAlso') || httpsForm.hsts !== h.hsts || httpsForm.http3 !== h.http3;
    });
    // Only what was changed goes in the checklist; the rest stays as it is.
    function saveHTTPS() {
      const h = detail.value.https;
      if (isBT.value) return propose({ op: 'https', enabled: true, httpMode: httpsForm.mode });
      if (!httpsForm.enabled) return propose({ op: 'https', enabled: false });
      const body = { op: 'https', enabled: true };
      if (!h.enable || httpsForm.cert !== h.cert) body.cert = httpsForm.cert;
      if (!h.enable || httpsForm.mode !== h.mode) body.httpMode = httpsForm.mode;
      if (httpsForm.hsts !== h.hsts) body.hsts = httpsForm.hsts;
      if (httpsForm.http3 !== h.http3) body.http3 = httpsForm.http3;
      return propose(body);
    }
    const certForm = reactive({ open: false, picked: [], email: '', mode: 'HTTPAlso' });
    const certNames = computed(() => {
      if (!detail.value) return [];
      const names = [detail.value.site.domain];
      for (const d of detail.value.domains) if (!names.includes(d.domain) && !d.domain.startsWith('*.')) names.push(d.domain);
      return names;
    });
    function openCert() {
      formError.value = '';
      Object.assign(certForm, { open: true, picked: [...certNames.value], email: '', mode: detail.value.edgeone ? 'HTTPAlso' : 'HTTPToHTTPS' });
    }
    function toggleCertName(n) {
      const i = certForm.picked.indexOf(n);
      if (i >= 0) certForm.picked.splice(i, 1); else certForm.picked.push(n);
    }
    const issueCert = () => {
      const [first, ...rest] = certNames.value.filter(n => certForm.picked.includes(n));
      propose({ op: 'cert', domain: first, otherDomains: rest, email: certForm.email.trim(), httpMode: certForm.mode });
    };

    // Reverse proxies.
    const proxyEd = reactive({ open: false, editing: false, name: '', path: '/', target: '', hostMode: '$host', host: '' });
    function openProxy(p) {
      formError.value = '';
      if (p) {
        const hostMode = ['$host', '$proxy_host'].includes(p.host) ? p.host : 'custom';
        Object.assign(proxyEd, { open: true, editing: true, name: p.name, path: p.path, target: p.target, hostMode, host: hostMode === 'custom' ? p.host : '' });
      } else {
        const used = new Set(detail.value.proxies.map(x => x.name));
        let name = 'proxy';
        for (let i = 2; used.has(name); i++) name = 'proxy' + i;
        Object.assign(proxyEd, { open: true, editing: false, name, path: '/', target: 'http://127.0.0.1:', hostMode: '$host', host: '' });
      }
    }
    const saveProxy = () => propose({ op: 'proxy_set', name: proxyEd.name.trim(), path: proxyEd.path.trim() || '/', target: proxyEd.target.trim(),
      host: proxyEd.hostMode === 'custom' ? proxyEd.host.trim() : proxyEd.hostMode });
    const toggleProxy = p => propose({ op: p.enabled ? 'proxy_off' : 'proxy_on', name: p.name });
    function removeProxy(p) {
      if (!confirm(`删除反向代理规则 ${p.name}（${p.path} → ${p.target}）？会先生成清单，确认后才删除，可以撤销。`)) return;
      propose({ op: 'proxy_remove', name: p.name });
    }

    // Rewrite rules and the config file.
    const rwDirty = computed(() => rw.content !== rw.base);
    const confDirty = computed(() => conf.content !== conf.base);
    async function useTemplate() {
      if (rwDirty.value && !confirm('套用模板会替换现在编辑框里的内容，继续吗？')) return;
      try {
        const o = open.value;
        const r = await api('GET', `/api/servers/${o.serverId}/websites/${o.siteId}/rewrite?name=${encodeURIComponent(rw.template)}`);
        rw.content = r.content;
      } catch (e) { notify(e.message, 'error'); }
    }
    const saveRewrite = () => propose({ op: 'rewrite', content: rw.content, template: rw.template !== 'default' && rw.content !== rw.base ? rw.template : '', baseHash: rw.hash });
    const saveConf = () => propose({ op: 'conf', content: conf.content, baseHash: conf.hash });
    function onConfKey(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (confDirty.value && !planning.value) saveConf(); }
      if (e.key === 'Tab' && !e.shiftKey) { // indent instead of leaving the box
        e.preventDefault();
        const t = e.target, s = t.selectionStart;
        t.setRangeText('    ', s, t.selectionEnd, 'end');
        t.dispatchEvent(new Event('input'));
      }
    }

    // Logs.
    const log = reactive({ kind: 'access', lines: 200, text: '', path: '', enabled: true, loading: false, error: '' });
    async function loadLog() {
      const o = open.value;
      if (!o) return;
      log.loading = true; log.error = '';
      try {
        const r = await api('GET', `/api/servers/${o.serverId}/websites/${o.siteId}/log?type=${log.kind}&lines=${log.lines}`);
        Object.assign(log, { text: r.lines, path: r.path, enabled: r.enabled });
      } catch (e) { log.error = e.message; } finally { log.loading = false; }
    }
    watch(() => [log.kind, log.lines], loadLog);

    // Backups, kept by 1Panel.
    const bk = reactive({ data: null, loading: false, error: '' });
    async function loadBackups() {
      const o = open.value;
      if (!o) return;
      bk.loading = true; bk.error = '';
      // Another site may be opened meanwhile; its backups win.
      try { const r = await api('GET', `/api/servers/${o.serverId}/websites/${o.siteId}/backups`); if (open.value === o) bk.data = r; }
      catch (e) { if (open.value === o) bk.error = e.message; } finally { if (open.value === o) bk.loading = false; }
    }
    const backupNow = () => propose({ op: 'backup' });
    const sched = reactive({ open: false, time: '03:00', keep: 7, account: '' });
    function openSchedule() {
      const s = bk.data && bk.data.schedule;
      const local = (bk.data ? bk.data.accounts : []).find(a => a.type === 'LOCAL');
      let account = '';
      if (s) {
        const hit = bk.data.accounts.find(a => s.account.startsWith(a.name) && a.type !== 'LOCAL');
        if (hit) account = hit.name;
      }
      Object.assign(sched, { open: true, time: (s && s.time) || '03:00', keep: (s && s.keep) || 7, account });
      if (!local && !account && bk.data && bk.data.accounts.length) sched.account = bk.data.accounts[0].name;
    }
    const remoteAccounts = computed(() => bk.data ? bk.data.accounts.filter(a => a.type !== 'LOCAL') : []);
    const saveSchedule = () => propose({ op: 'backup_schedule', time: sched.time, keep: Number(sched.keep) || 7, account: sched.account }).then(ok => { if (ok) sched.open = false; });
    function unschedule() {
      if (!confirm('取消这个网站的每日定时备份？已有的备份文件会保留。会先生成清单，确认后才执行，可以撤销。')) return;
      propose({ op: 'backup_unschedule' });
    }
    const backupTime = b => b.createdAt ? new Date(b.createdAt).toLocaleString('zh-CN', { hour12: false }) : b.file;
    function backupNote(b) {
      if (b.note) return b.note.replace(/^Miao Panel\s*/, '');
      return b.automatic ? '定时备份' : '';
    }
    function restore(b) {
      if (!confirm(`把网站 ${site.value.domain} 恢复到 ${backupTime(b)} 的备份？网站目录和配置会换成备份里的，之后的改动会丢失（数据库不变）。恢复前会先把现在的网站备份一份。会先生成清单，确认后才执行。`)) return;
      propose({ op: 'restore', backup: b.file, when: backupTime(b) + ' 的备份' });
    }
    const fetching = ref(0);
    async function downloadBackup(b) {
      const o = open.value;
      fetching.value = b.id;
      try {
        const r = await api('POST', `/api/servers/${o.serverId}/websites/${o.siteId}/backups/${b.id}/fetch`);
        const l = await api('POST', `/api/servers/${o.serverId}/files/link`, { path: r.path });
        const a = document.createElement('a');
        a.href = l.url; a.download = '';
        document.body.appendChild(a); a.click(); a.remove();
        notify('正在下载 ' + b.file);
      } catch (e) { notify(e.message, 'error'); } finally { fetching.value = 0; }
    }

    // A new site & Cross-panel migration wizard.
    const createForm = reactive({ open: false, serverId: 0, domain: '', type: 'proxy', proxy: 'http://127.0.0.1:' });
    const migrate = reactive({ open: false, sourceId: 0, domain: '' });
    const canMigrate = computed(() => props.servers.length >= 2 && props.servers.some(s => s.adapter === '1panel'));
    function openMigrate(sourceId, domain) {
      Object.assign(migrate, { open: true, sourceId: sourceId || props.server || 0, domain: domain || '' });
    }
    function onMigrateDone() {
      loadList(true);
    }
    function openCreate() {
      formError.value = '';
      const s = usable.value.find(x => String(x.id) === serverFilter.value) || usable.value[0];
      Object.assign(createForm, { open: true, serverId: s ? s.id : 0, domain: '', type: 'proxy', proxy: 'http://127.0.0.1:' });
    }
    async function create() {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/websites/plan', { serverId: createForm.serverId, op: 'create', domain: createForm.domain.trim(),
          type: createForm.type, proxy: createForm.type === 'proxy' ? createForm.proxy.trim() : '' });
        createForm.open = false;
      } catch (e) { formError.value = e.message; } finally { planning.value = false; }
    }
    watch(() => JSON.stringify([proxyEd, certForm, createForm]), () => { if (!planning.value) formError.value = ''; });

    const visitURL = computed(() => site.value ? (site.value.https ? 'https://' : 'http://') + site.value.domain : '');
    // What is open, for the AI side panel.
    watch(() => [open.value, site.value && site.value.domain, section.value], () => {
      if (!open.value || !site.value) { emit('context', ''); return; }
      const sec = (SITE_SECTIONS.find(x => x.id === section.value) || {}).text;
      emit('context', `网站 ${site.value.domain}（服务器 ${detail.value.serverName}）· ${sec}`);
    });
    const eoDomains = computed(() => detail.value && detail.value.edgeone ? detail.value.edgeone.domains.map(d => d.name) : []);
    const onCachePlan = p => { plan.value = p; };
    // Opening a site or the new-site sheet from elsewhere (search, the overview).
    watch(() => props.request, r => {
      if (r && r.serverId && r.siteId) openSite(r.serverId, r.siteId, r.section);
      if (r && r.create) { open.value = null; detail.value = null; loadList().then(() => { if (usable.value.length) openCreate(); }); }
      if (r && r.migrate) { openMigrate(r.sourceId, r.domain); }
    }, { immediate: true });
    const modeText = m => (HTTP_MODES.find(x => x.id === m) || { text: '已开启' }).text;
    const modeHint = m => (HTTP_MODES.find(x => x.id === m) || { hint: '' }).hint;

    return { SITE_TYPES, HTTP_MODES, REWRITE_TEMPLATES, panelName, isBT, list, loading, error, serverFilter, q, panels, shownServers, total, usable, open, detail, dLoading, dError,
      section, sections, site, plan, planning, formError, loadList, openSite, back, loadDetail, planDone, closePlan, planServerName, setRunning, removeSite, ask,
      domainForm, addDomain, removeDomain, httpsForm, certOptions, httpsChanged, saveHTTPS, certForm, certNames, openCert, toggleCertName, issueCert,
      proxyEd, openProxy, saveProxy, toggleProxy, removeProxy, rw, rwDirty, useTemplate, saveRewrite, conf, confDirty, saveConf, onConfKey,
      log, loadLog, bk, loadBackups, backupNow, sched, openSchedule, remoteAccounts, saveSchedule, unschedule, backupTime, backupNote, restore, fetching, downloadBackup, BACKUP_KEEP,
      createForm, openCreate, create, migrate, canMigrate, openMigrate, onMigrateDone, visitURL, eoDomains, onCachePlan, modeText, modeHint, certLeft, certLevel };
  },
  template: `
  <div class="site-page">
    <!-- The list -->
    <template v-if="!open">
      <div class="page-head" v-if="!server"><p>1Panel 和宝塔上的网站：域名、HTTPS 证书、反向代理、伪静态、Nginx 配置与跨机无痛迁移。每次修改都会先生成一份清单，确认后才执行，执行后可以撤销。</p></div>
      <div class="stat-bar site-bar">
        <label class="field" v-if="panels.length > 1 && !server"><span>服务器</span>
          <select v-model="serverFilter" aria-label="服务器"><option value="">全部</option><option v-for="s in panels" :key="s.id" :value="String(s.id)">{{ s.name }}</option></select></label>
        <label class="field site-search"><span>搜索</span>
          <input type="search" v-model="q" placeholder="域名或备注" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" @keydown.esc="q = ''"></label>
        <span class="grow"></span>
        <fresh-note :data="list"></fresh-note>
        <span class="small tertiary" v-if="list">{{ total }} 个网站</span>
        <button class="plain icon-only" @click="loadList(true)" :disabled="loading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button>
        <button v-if="servers.length >= 1" @click="openMigrate(serverFilter ? Number(serverFilter) : 0, '')" title="宝塔 / 1Panel 跨机站点无痛迁移预检与切流向导"><ui-icon name="switch"></ui-icon>跨机迁移</button>
        <button class="primary" @click="openCreate" :disabled="!usable.length"><ui-icon name="plus"></ui-icon>新建网站</button>
      </div>
      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="notice" v-if="loading && !list"><span class="spinner"></span>正在读取各台服务器上的网站……</div>
      <div class="group" v-if="list && !panels.length">
        <div class="row"><ui-icon name="info" class="lg" style="color: var(--accent)"></ui-icon><div class="grow">还没有装了 1Panel 或宝塔的服务器。添加服务器并识别环境后，在服务器的「连接设置」里填写面板的接口密钥。
          <span class="small secondary block" v-if="list.others && list.others.length">{{ list.others.join('、') }} 的网站请先在面板里管理。</span></div></div>
      </div>

      <section class="site-server" v-for="s in shownServers" :key="s.id">
        <div class="group-title site-server-title">
          <template v-if="!server"><ui-icon name="server"></ui-icon><span>{{ s.name }}</span></template>
          <span class="tertiary small" v-if="s.openresty && s.openresty.installed">OpenResty {{ s.openresty.version }}<span class="sdot" :class="s.openresty.running ? 'good' : 'crit'"></span>{{ s.openresty.running ? '运行中' : '没有运行' }}</span>
          <span class="tertiary small" v-else-if="s.openresty">没有安装 OpenResty</span>
          <span class="tertiary small" v-if="s.panel === 'bt'">宝塔面板</span>
          <span v-if="loading" class="spinner inline"></span>
        </div>
        <div class="group" v-if="s.noPanel">
          <div class="row"><ui-icon name="plug" class="lg" style="color: var(--accent)"></ui-icon>
            <div class="grow">还没有配置{{ panelName(s.panel) }}接口<span class="small secondary block">在服务器的「连接设置」里填写{{ panelName(s.panel) }}面板的端口和接口密钥，就能在这里管理网站。</span></div>
            <button @click="$emit('server', s.id)">去填写</button></div>
        </div>
        <div class="group" v-else-if="s.error"><div class="row"><ui-icon name="alert" class="st-crit"></ui-icon><div class="grow secondary">{{ s.error }}</div>
          <button class="plain" @click="loadList">重试</button></div></div>
        <div class="group site-group" v-else>
          <div class="table-wrap">
            <table class="table site-table">
              <thead><tr><th>网站</th><th>类型</th><th>状态</th><th>HTTPS</th><th class="ops"><span class="sr-only">操作</span></th></tr></thead>
              <tbody>
                <tr v-for="x in s.shown" :key="x.id" class="site-row" @click="openSite(s.id, x.id)">
                  <td><div class="site-name">{{ x.domain }}</div><div class="small tertiary" v-if="x.remark || x.app || x.runtime">{{ [x.remark, x.app, x.runtime].filter(Boolean).join(' · ') }}</div></td>
                  <td class="nowrap">{{ SITE_TYPES[x.type] || x.type }}</td>
                  <td class="nowrap"><span class="sdot" :class="x.running ? 'good' : 'off'"></span>{{ x.running ? '运行中' : '已停止' }}</td>
                  <td class="nowrap"><template v-if="x.https"><span class="sdot" :class="certLevel(x.certDays)"></span>{{ certLeft(x.certDays) || '已开启' }}</template>
                    <span class="tertiary" v-else>未开启</span></td>
                  <td class="site-ops"><button class="link small" @click.stop="openSite(s.id, x.id)" :aria-label="'管理 ' + x.domain">管理</button></td>
                </tr>
                <tr v-if="!s.shown.length"><td colspan="5" class="secondary">{{ s.sites.length ? '没有符合条件的网站' : '这台服务器上还没有网站，点「新建网站」开始' }}</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </template>

    <!-- One site -->
    <template v-else>
      <div class="site-head">
        <button class="plain" @click="back"><ui-icon name="chevron" class="flip"></ui-icon>网站</button>
        <template v-if="site">
          <div class="grow site-title">
            <h2>{{ site.domain }}</h2>
            <div class="small secondary"><span class="sdot" :class="site.running ? 'good' : 'off'"></span>{{ site.running ? '运行中' : '已停止' }} · {{ SITE_TYPES[site.type] || site.type }} · {{ detail.serverName }}</div>
          </div>
          <div class="site-actions">
            <a class="btn plain" :href="visitURL" target="_blank" rel="noopener"><ui-icon name="link"></ui-icon>访问</a>
            <button v-if="canMigrate" @click="openMigrate(detail.serverId, site.domain)" title="将此网站无痛迁移到目标 1Panel 服务器"><ui-icon name="switch"></ui-icon>跨机迁移</button>
            <button @click="ask"><ui-icon name="sparkles"></ui-icon>让 AI 检查</button>
            <button @click="setRunning(!site.running)" :disabled="planning">{{ site.running ? '停止' : '启动' }}</button>
            <button class="plain destructive icon-only" v-if="!isBT" @click="removeSite" :disabled="planning" title="删除网站" aria-label="删除网站"><ui-icon name="trash"></ui-icon></button>
          </div>
        </template>
        <span class="grow" v-else></span>
        <span class="spinner inline" v-if="dLoading"></span>
      </div>
      <div class="site-fresh" v-if="detail"><fresh-note :data="detail"></fresh-note>
        <button class="plain icon-only" @click="loadDetail(true)" :disabled="dLoading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button></div>
      <div class="notice" v-if="dError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ dError }}<button class="plain" @click="loadDetail(true)">重试</button></div>
      <div class="notice" v-if="dLoading && !detail"><span class="spinner"></span>正在读取网站……</div>

      <template v-if="detail">
        <nav class="subtabs site-tabs" role="tablist" aria-label="网站设置">
          <button v-for="s in sections" :key="s.id" role="tab" :aria-selected="section === s.id" :class="{on: section === s.id}" @click="section = s.id">{{ s.text }}</button>
        </nav>
        <div class="alerts" v-if="detail.problems && detail.problems.length">
          <div class="alert al-warn" v-for="p in detail.problems" :key="p"><ui-icon name="warn"></ui-icon><span class="grow">{{ p }}</span></div>
        </div>

        <!-- Overview -->
        <div v-if="section === 'overview'">
          <div class="group">
            <div class="row"><span class="k">状态</span><span class="v"><span class="sdot" :class="site.running ? 'good' : 'off'"></span>{{ site.running ? '运行中' : '已停止（访客看到「网站已停止」页面）' }}</span></div>
            <div class="row"><span class="k">类型</span><span class="v">{{ SITE_TYPES[site.type] || site.type }}<template v-if="site.runtime"> · {{ site.runtime }}</template></span></div>
            <div class="row" v-if="detail.proxy"><span class="k">后端</span><span class="v mono">{{ detail.proxy }}</span></div>
            <div class="row"><span class="k">域名</span><span class="v">{{ detail.domains.map(d => d.port === 80 ? d.domain : d.domain + ':' + d.port).join('、') }}</span></div>
            <div class="row"><span class="k">HTTPS</span><span class="v">
              <template v-if="detail.https.enable"><span class="sdot" :class="certLevel(detail.https.days)"></span>{{ modeText(detail.https.mode) }} · 证书{{ certLeft(detail.https.days) }}{{ detail.https.autoRenew ? '，自动续签' : '' }}</template>
              <template v-else>未开启</template></span></div>
            <div class="row" v-if="detail.edgeone"><span class="k">EdgeOne</span><span class="v">{{ detail.edgeone.domains.map(d => d.name).join('、') }} 经过 EdgeOne（站点 {{ detail.edgeone.zone }}）</span></div>
            <div class="row"><span class="k">网站目录</span><span class="v mono">{{ site.sitePath || '—' }}</span></div>
            <div class="row"><span class="k">日志</span><span class="v">访问日志{{ detail.accessLog ? '开' : '关' }} · 错误日志{{ detail.errorLog ? '开' : '关' }}</span></div>
          </div>
          <div class="alerts">
            <div class="alert al-warn" v-if="detail.https.enable && detail.https.uncovered && detail.https.uncovered.length"><ui-icon name="warn"></ui-icon>
              <span class="grow">证书不包含 {{ detail.https.uncovered.join('、') }}，用 https:// 访问它们时浏览器会报证书错误。</span>
              <button class="link small" @click="section = 'https'; openCert()">重新申请证书</button></div>
            <div class="alert al-warn" v-if="detail.https.enable && detail.https.days != null && detail.https.days <= 15 && !detail.https.autoRenew"><ui-icon name="warn"></ui-icon>
              <span class="grow">证书{{ certLeft(detail.https.days) }}，而且不会自动续签。</span><button class="link small" @click="section = 'https'">去处理</button></div>
            <div class="alert al-info" v-if="!detail.https.enable"><ui-icon name="info"></ui-icon><span class="grow">这个网站还没有开启 HTTPS。</span>
              <button class="link small" @click="section = 'https'">开启 HTTPS</button></div>
          </div>
        </div>

        <!-- Domains -->
        <div v-if="section === 'domains'">
          <div class="group">
            <div class="row" v-for="d in detail.domains" :key="d.id">
              <span class="grow"><b>{{ d.domain }}</b><span class="small tertiary"> · 端口 {{ d.port }}</span><span class="tag" v-if="d.domain === site.domain">主域名</span></span>
              <button class="link small danger" v-if="d.domain !== site.domain" @click="removeDomain(d)" :disabled="planning" :aria-label="'删除域名 ' + d.domain">删除</button>
            </div>
          </div>
          <div class="group-title">添加域名</div>
          <div class="group">
            <div class="row form"><span class="k">域名</span><span class="v"><input v-model="domainForm.domain" placeholder="例如 www.example.com" aria-label="要添加的域名" autocapitalize="off" spellcheck="false" @keydown.enter="domainForm.domain.trim() && addDomain()"></span></div>
            <div class="row form"><span class="k">端口</span><span class="v"><input type="number" min="1" max="65535" v-model.number="domainForm.port" aria-label="端口"><span class="small secondary block">一般用 80；HTTPS 会自动加上 443</span></span></div>
            <div class="row"><span class="grow small secondary">域名还要解析到这台服务器（或 EdgeOne）才能访问。</span>
              <button class="primary" @click="addDomain" :disabled="planning || !domainForm.domain.trim()">生成清单</button></div>
          </div>
        </div>

        <!-- HTTPS -->
        <div v-if="section === 'https'">
          <div class="group" v-if="detail.https.enable">
            <div class="row"><span class="k">证书</span><span class="v">{{ (detail.https.certNames || []).join('、') }}</span></div>
            <div class="row"><span class="k">到期</span><span class="v"><span class="sdot" :class="certLevel(detail.https.days)"></span>{{ detail.https.expires ? detail.https.expires.slice(0, 10) : '—' }}（{{ certLeft(detail.https.days) }}）</span></div>
            <div class="row"><span class="k">自动续签</span><span class="v">{{ detail.https.autoRenew ? '开（' + panelName(detail.panel) + '在到期前自动续签）' : '关' }}</span></div>
          </div>
          <!-- 宝塔: switch the redirect, or get a free certificate -->
          <div class="group" v-if="isBT">
            <template v-if="detail.https.enable">
              <label class="row form site-check"><input type="checkbox" :checked="httpsForm.mode === 'HTTPToHTTPS'" @change="httpsForm.mode = $event.target.checked ? 'HTTPToHTTPS' : 'HTTPAlso'">
                <span class="grow"><b>HTTP 自动跳转到 HTTPS</b><span class="small secondary block">换证书、关闭 HTTPS、HSTS 请在宝塔面板里设置。</span></span></label>
              <div class="alert al-warn site-inline" v-if="detail.edgeone && httpsForm.mode !== 'HTTPAlso'"><ui-icon name="warn"></ui-icon>
                <span class="grow">这个网站经过 EdgeOne。如果 EdgeOne 用 HTTP 回源，跳转到 HTTPS 会让访问陷入循环。</span></div>
              <div class="row"><button class="link small" @click="openCert">重新申请免费证书</button><span class="grow"></span>
                <button class="primary" @click="saveHTTPS" :disabled="planning || !httpsChanged">生成清单</button></div>
            </template>
            <div class="row" v-else><span class="grow">还没有开启 HTTPS<span class="small secondary block">让宝塔向 Let's Encrypt 申请免费证书并开启 HTTPS，到期前自动续签。</span></span>
              <button class="primary" @click="openCert">申请免费证书</button></div>
          </div>
          <div class="group" v-else>
            <label class="row form site-check"><input type="checkbox" v-model="httpsForm.enabled"><span class="grow"><b>开启 HTTPS</b>
              <span class="small secondary block">用 1Panel 里的证书。</span></span></label>
            <template v-if="httpsForm.enabled">
              <div class="row form"><span class="k">证书</span><span class="v">
                <select v-model="httpsForm.cert" aria-label="证书" v-if="certOptions.length">
                  <option v-for="c in certOptions" :key="c.domain" :value="c.domain">{{ c.names.join('、') }}（{{ certLeft(c.days) }}{{ c.covers < detail.domains.length ? '，不包含全部域名' : '' }}）</option></select>
                <span class="small secondary block" v-else>1Panel 里没有能用于这个网站的证书。</span>
                <button class="link small" @click="openCert">申请免费证书（Let's Encrypt）</button></span></div>
              <div class="row form"><span class="k">访问方式</span><span class="v">
                <select v-model="httpsForm.mode" aria-label="访问方式"><option v-for="m in HTTP_MODES" :key="m.id" :value="m.id">{{ m.text }}</option></select>
                <span class="small secondary block">{{ modeHint(httpsForm.mode) }}</span></span></div>
              <label class="row form site-check"><input type="checkbox" v-model="httpsForm.hsts"><span class="grow">HSTS<span class="small secondary block">浏览器记住以后只用 HTTPS 访问。开启后，就算关掉 HTTPS，访问过的浏览器也会在一段时间内打不开网站。</span></span></label>
              <label class="row form site-check"><input type="checkbox" v-model="httpsForm.http3"><span class="grow">HTTP/3<span class="small secondary block">更快的新协议，需要防火墙放行 UDP 443 端口。</span></span></label>
            </template>
            <div class="alert al-warn site-inline" v-if="detail.edgeone && httpsForm.enabled && httpsForm.mode !== 'HTTPAlso'"><ui-icon name="warn"></ui-icon>
              <span class="grow">这个网站经过 EdgeOne。如果 EdgeOne 用 HTTP 回源，跳转到 HTTPS 会让访问陷入循环，请选「HTTP 和 HTTPS 都能访问」。</span></div>
            <div class="row"><span class="grow"></span>
              <button class="primary" @click="saveHTTPS" :disabled="planning || !httpsChanged || (httpsForm.enabled && !httpsForm.cert)">生成清单</button></div>
          </div>
        </div>

        <!-- Reverse proxies -->
        <div v-if="section === 'proxy'">
          <div class="group">
            <div class="row" v-if="!detail.proxies.length"><span class="grow secondary">还没有反向代理规则。反向代理可以把某个路径（比如 /api）转给另一个程序。</span></div>
            <div class="row site-proxy" v-for="p in detail.proxies" :key="p.name" :class="{off: !p.enabled}">
              <div class="grow">
                <div><b class="mono">{{ p.path }}</b> → <span class="mono">{{ p.target }}</span></div>
                <div class="small tertiary">规则 {{ p.name }}{{ p.name === 'root' && site.type === 'proxy' ? '（网站的主规则）' : '' }} · Host {{ p.host }}<template v-if="!p.enabled"> · 已停用</template><template v-if="p.cache"> · 开了缓存</template><template v-if="p.cors"> · 允许跨域</template></div>
              </div>
              <button class="link small" @click="openProxy(p)" v-if="p.enabled">修改</button>
              <button class="link small" @click="toggleProxy(p)" :disabled="planning">{{ p.enabled ? '停用' : '启用' }}</button>
              <button class="link small danger" @click="removeProxy(p)" :disabled="planning">删除</button>
            </div>
          </div>
          <div class="site-toolbar"><button class="primary" @click="openProxy()"><ui-icon name="plus"></ui-icon>添加规则</button></div>
        </div>

        <!-- Rewrite rules -->
        <div v-if="section === 'rewrite'">
          <div class="stat-bar site-bar">
            <label class="field"><span>模板</span><select v-model="rw.template" aria-label="伪静态模板"><option v-for="t in REWRITE_TEMPLATES" :key="t" :value="t">{{ t }}</option></select></label>
            <button @click="useTemplate">套用模板</button>
            <span class="grow small tertiary"><template v-if="!isBT">现在用的是 {{ rw.name }}</template></span>
            <button class="plain" @click="rw.content = rw.base" :disabled="!rwDirty">还原</button>
            <button class="primary" @click="saveRewrite" :disabled="planning || !rwDirty">生成清单</button>
          </div>
          <textarea class="site-code" v-model="rw.content" rows="14" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" aria-label="伪静态规则"
            placeholder="还没有伪静态规则。可以选一个模板套用，或者直接写 Nginx 的 location / rewrite 规则"></textarea>
          <p class="small secondary">WordPress、ThinkPHP 这类程序需要伪静态规则，链接才能正常打开。{{ panelName(detail.panel) }}会先检查规则，有错误会拒绝并保留原来的。</p>
        </div>

        <!-- Config file -->
        <div v-if="section === 'conf'">
          <div class="stat-bar site-bar">
            <span class="grow small tertiary mono ellipsis" :title="conf.path">{{ conf.path }}</span>
            <span class="tag dirty" v-if="confDirty">未保存</span>
            <button class="plain" @click="conf.content = conf.base" :disabled="!confDirty">还原</button>
            <button class="primary" @click="saveConf" :disabled="planning || !confDirty" title="Ctrl+S">生成清单</button>
          </div>
          <textarea class="site-code tall" v-model="conf.content" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" aria-label="Nginx 配置文件" @keydown="onConfKey"></textarea>
          <p class="small secondary">这是 1Panel 为这个网站生成的 Nginx 配置。保存前会显示改了哪几行；1Panel 会先用 nginx -t 检查，不通过会自动恢复原文件。HTTPS、反向代理这些用上面对应的页面改更稳妥。</p>
        </div>

        <!-- Logs -->
        <div v-if="section === 'logs'">
          <div class="stat-bar site-bar">
            <span class="segmented"><button :class="{on: log.kind === 'access'}" @click="log.kind = 'access'">访问日志</button><button :class="{on: log.kind === 'error'}" @click="log.kind = 'error'">错误日志</button></span>
            <label class="field"><span>最后</span><select v-model.number="log.lines" aria-label="行数"><option :value="100">100 行</option><option :value="200">200 行</option><option :value="500">500 行</option><option :value="2000">2000 行</option></select></label>
            <span class="grow small tertiary mono ellipsis" :title="log.path">{{ log.path }}</span>
            <button class="plain icon-only" @click="loadLog" :disabled="log.loading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button>
          </div>
          <div class="notice" v-if="log.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ log.error }}</div>
          <div class="notice" v-if="!log.enabled"><ui-icon name="info"></ui-icon>这个网站关掉了{{ log.kind === 'access' ? '访问' : '错误' }}日志，可以在 1Panel 里打开。</div>
          <pre class="site-log" v-if="log.text">{{ log.text }}</pre>
          <div class="notice" v-else-if="!log.loading && !log.error"><ui-icon name="info"></ui-icon>日志是空的。</div>
          <div class="notice" v-if="log.loading && !log.text"><span class="spinner"></span>正在读取日志……</div>
        </div>

        <!-- Backups -->
        <div v-if="section === 'backups'">
          <div class="stat-bar site-bar">
            <span class="grow small secondary">{{ isBT ? '宝塔把网站目录打包备份' : '1Panel 把网站目录和 Nginx 配置打包备份' }}；数据库不在网站备份里，要另外备份。</span>
            <button class="plain icon-only" @click="loadBackups" :disabled="bk.loading" title="刷新" aria-label="刷新"><ui-icon name="refresh"></ui-icon></button>
            <button class="primary" @click="backupNow" :disabled="planning">立即备份</button>
          </div>
          <div class="notice" v-if="bk.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ bk.error }}</div>
          <div class="notice" v-if="bk.loading && !bk.data"><span class="spinner"></span>正在读取备份……</div>
          <template v-if="bk.data">
            <div class="group-title" v-if="!isBT">定时备份</div>
            <div class="group" v-if="!isBT">
              <div class="row" v-if="bk.data.schedule">
                <span class="grow"><b>每天 {{ bk.data.schedule.time || bk.data.schedule.spec }}</b><span class="small secondary"> · 保留最近 {{ bk.data.schedule.keep }} 份 · {{ bk.data.schedule.account }}</span>
                  <span class="small tertiary block" v-if="bk.data.schedule.lastAt">上次 {{ bk.data.schedule.lastAt }}<span v-if="bk.data.schedule.lastStatus === 'Failed'" class="st-crit-text"> 失败</span></span>
                  <span class="small tertiary block" v-if="!bk.data.schedule.enabled">在 1Panel 里被停用了</span></span>
                <button class="plain small" @click="openSchedule" :disabled="planning">修改</button>
                <button class="link small danger" @click="unschedule" :disabled="planning">取消</button>
              </div>
              <div class="row" v-else>
                <span class="grow">还没有定时备份<span class="small secondary block">由 1Panel 的计划任务在服务器上运行，Miao Panel 关着也会备份。</span></span>
                <button class="plain small" @click="openSchedule" :disabled="planning" v-if="!sched.open">设置</button>
              </div>
              <div class="row small secondary" v-for="o in bk.data.others" :key="o.name">
                <ui-icon name="info"></ui-icon><span class="grow">1Panel 的计划任务「{{ o.name }}」也会备份这个网站（{{ o.time ? '每天 ' + o.time : o.spec }}，保留 {{ o.keep }} 份）</span></div>
            </div>
            <div class="group" v-if="sched.open">
              <div class="row form"><span class="k">时间</span><span class="v"><input type="time" v-model="sched.time" aria-label="每天几点备份" step="60"><span class="small secondary block">服务器的时间，选访问少的时候</span></span></div>
              <div class="row form"><span class="k">保留</span><span class="v"><select v-model.number="sched.keep" aria-label="保留几份"><option v-for="n in BACKUP_KEEP" :key="n" :value="n">最近 {{ n }} 份</option></select></span></div>
              <div class="row form"><span class="k">放在</span><span class="v">
                <select v-model="sched.account" aria-label="放在哪里"><option value="">服务器本机</option><option v-for="a in remoteAccounts" :key="a.id" :value="a.name">{{ a.name }}（{{ a.type }}）</option></select>
                <span class="small secondary block" v-if="!sched.account">服务器坏了备份会一起丢。{{ remoteAccounts.length ? '' : '可以先在 1Panel「备份账号」里添加 COS 等存储，再回来选它。' }}</span></span></div>
              <div class="row"><span class="grow"></span>
                <button class="plain" @click="sched.open = false">取消</button>
                <button class="primary" @click="saveSchedule" :disabled="planning || !sched.time">生成清单</button></div>
            </div>

            <div class="group-title">备份（{{ bk.data.backups.length }}）</div>
            <div class="group">
              <div class="row" v-for="b in bk.data.backups" :key="b.id">
                <span class="grow"><b>{{ backupTime(b) }}</b> <span class="tag" v-if="backupNote(b)">{{ backupNote(b) }}</span>
                  <span class="small tertiary block ellipsis" :title="b.file">{{ b.account }} · <span class="mono">{{ b.file }}</span></span>
                  <span class="small block" v-if="b.status && b.status !== 'Success'"><span class="sdot" :class="b.status === 'Failed' ? 'crit' : 'off'"></span>{{ b.status === 'Failed' ? '失败：' + (b.message || '') : '进行中' }}</span></span>
                <template v-if="!b.status || b.status === 'Success'">
                  <button class="plain small" @click="downloadBackup(b)" :disabled="fetching === b.id">{{ fetching === b.id ? '准备中…' : '下载' }}</button>
                  <button class="plain small" v-if="!isBT" @click="restore(b)" :disabled="planning">恢复</button>
                </template>
              </div>
              <div class="row small secondary" v-if="!bk.data.backups.length"><ui-icon name="info"></ui-icon><span class="grow">还没有备份。改网站之前建议先点「立即备份」。</span></div>
            </div>
          </template>
        </div>

        <!-- EdgeOne cache -->
        <div v-if="section === 'cache' && detail.edgeone">
          <p class="small secondary site-lead">{{ eoDomains.join('、') }} 经过 EdgeOne。清除或预热会先生成清单，确认后提交给 EdgeOne。</p>
          <eo-cache-form :domains="eoDomains" :server-id="detail.serverId" @plan="onCachePlan"></eo-cache-form>
        </div>
      </template>
    </template>

    <!-- New site -->
    <div class="sheet-mask" v-if="createForm.open" @click.self="createForm.open = false">
      <div class="sheet" role="dialog" aria-label="新建网站">
        <h2>新建网站</h2>
        <p>由 1Panel 的 OpenResty 提供服务。会先生成清单，确认后才创建，可以撤销。</p>
        <div class="group">
          <div class="row form" v-if="usable.length > 1"><span class="k">服务器</span><span class="v"><select v-model.number="createForm.serverId" aria-label="服务器">
            <option v-for="s in usable" :key="s.id" :value="s.id">{{ s.name }}</option></select></span></div>
          <div class="row form"><span class="k">域名</span><span class="v"><input v-model="createForm.domain" placeholder="例如 blog.example.com" aria-label="域名" autocapitalize="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">类型</span><span class="v"><span class="segmented">
            <button :class="{on: createForm.type === 'proxy'}" @click="createForm.type = 'proxy'">反向代理</button>
            <button :class="{on: createForm.type === 'static'}" @click="createForm.type = 'static'">静态网站</button></span>
            <span class="small secondary block">{{ createForm.type === 'proxy' ? '转给服务器上的一个程序，比如 Docker 里的 Halo、Node 应用' : '直接提供 HTML、图片等文件' }}</span></span></div>
          <div class="row form" v-if="createForm.type === 'proxy'"><span class="k">后端地址</span><span class="v"><input v-model="createForm.proxy" placeholder="http://127.0.0.1:8090" aria-label="后端地址" autocapitalize="off" spellcheck="false"></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="createForm.open = false">取消</button>
          <button class="primary" @click="create" :disabled="planning || !createForm.domain.trim() || !createForm.serverId">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- A reverse proxy rule -->
    <div class="sheet-mask" v-if="proxyEd.open" @click.self="proxyEd.open = false">
      <div class="sheet" role="dialog" :aria-label="proxyEd.editing ? '修改反向代理' : '添加反向代理'">
        <h2>{{ proxyEd.editing ? '修改反向代理' : '添加反向代理' }}</h2>
        <p>访问这个网站的某个路径时，由 OpenResty 转给后端程序。</p>
        <div class="group">
          <div class="row form"><span class="k">路径</span><span class="v"><input v-model="proxyEd.path" placeholder="/api；/ 表示整个网站" aria-label="路径" autocapitalize="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">后端地址</span><span class="v"><input v-model="proxyEd.target" placeholder="http://127.0.0.1:8080" aria-label="后端地址" autocapitalize="off" spellcheck="false"></span></div>
          <div class="row form"><span class="k">Host</span><span class="v"><span class="segmented wrap">
            <button :class="{on: proxyEd.hostMode === '$host'}" @click="proxyEd.hostMode = '$host'">访客访问的域名</button>
            <button :class="{on: proxyEd.hostMode === '$proxy_host'}" @click="proxyEd.hostMode = '$proxy_host'">后端地址里的域名</button>
            <button :class="{on: proxyEd.hostMode === 'custom'}" @click="proxyEd.hostMode = 'custom'">自定义</button></span>
            <input v-if="proxyEd.hostMode === 'custom'" v-model="proxyEd.host" placeholder="例如 api.example.com" aria-label="自定义 Host" autocapitalize="off" spellcheck="false">
            <span class="small secondary block">后端是自己服务器上的程序选第一个；代理到别人的网站（例如 CDN、对象存储）选第二个。</span></span></div>
          <div class="row form"><span class="k">规则名称</span><span class="v"><input v-model="proxyEd.name" :disabled="proxyEd.editing" aria-label="规则名称" autocapitalize="off" spellcheck="false">
            <span class="small secondary block">字母、数字、_ 和 -</span></span></div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="proxyEd.open = false">取消</button>
          <button class="primary" @click="saveProxy" :disabled="planning || !proxyEd.target.trim() || !proxyEd.name.trim()">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- A free certificate -->
    <div class="sheet-mask" v-if="certForm.open" @click.self="certForm.open = false">
      <div class="sheet" role="dialog" aria-label="申请免费证书">
        <h2>申请免费证书</h2>
        <p>让 1Panel 向 Let's Encrypt 申请，签发后自动开启 HTTPS，到期前 1Panel 会自动续签。</p>
        <div class="group">
          <div class="row form"><span class="k">包含的域名</span><span class="v">
            <label class="site-pick" v-for="n in certNames" :key="n"><input type="checkbox" :checked="certForm.picked.includes(n)" @change="toggleCertName(n)">{{ n }}</label></span></div>
          <div class="row form"><span class="k">访问方式</span><span class="v">
            <select v-model="certForm.mode" aria-label="访问方式"><option v-for="m in HTTP_MODES" :key="m.id" :value="m.id">{{ m.text }}</option></select></span></div>
          <div class="row form"><span class="k">邮箱</span><span class="v"><input v-model="certForm.email" type="email" placeholder="1Panel 里还没有 Let's Encrypt 账号时需要" aria-label="邮箱" autocapitalize="off" spellcheck="false"></span></div>
        </div>
        <p class="small secondary">Let's Encrypt 会访问 http://域名/.well-known/ 来验证，所以这些域名要已经解析到这台服务器（经过 EdgeOne 也可以），80 端口要能访问。</p>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions"><button @click="certForm.open = false">取消</button>
          <button class="primary" @click="issueCert" :disabled="planning || !certForm.picked.length">{{ planning ? '正在生成……' : '生成清单' }}</button></div>
      </div>
    </div>

    <!-- Cross-Panel Site Migration Wizard -->
    <site-migration-wizard :open="migrate.open" :servers="servers" :panel-servers="panels"
      :initial-source-id="migrate.sourceId" :initial-domain="migrate.domain"
      @close="migrate.open = false" @done="onMigrateDone" @server="id => $emit('server', id)"></site-migration-wizard>

    <!-- The checklist to confirm -->
    <div class="sheet-mask" v-if="plan" @click.self="closePlan">
      <div class="sheet plan-sheet" role="dialog" aria-label="确认清单">
        <h2>{{ plan.title }}</h2>
        <p>勾选后点「执行」，确认后才会生效；执行后可以在这里或「建议」页撤销。</p>
        <plan-card :plan="plan" :server-name="planServerName" @done="planDone"></plan-card>
        <div class="sheet-actions"><button @click="closePlan">关闭</button></div>
      </div>
    </div>
  </div>`,
};

// 存储: COS buckets — their files, their settings, and how exposed each
// one is. Files change at once (and go in the log); a setting saved here

const NoticePage = {
  props: { active: Boolean },
  emits: ['unread', 'ask'],
  setup(props, { emit }) {
    const data = ref(null);
    const error = ref('');
    const busy = ref('');
    const form = reactive({ daily: true, dailyAt: '09:00', alertRisk: true, alertLeak: true, alertCert: true, alertRenew: true, alertCloud: true, alertBlock: true });
    const hook = reactive({ url: '', secret: '', editing: false });
    // The form follows what is saved, unless it has changes not saved yet
    // (coming back to the page reloads the list, not your edits).
    let saved = '';
    const formNow = () => JSON.stringify(form);
    function take(v, force) {
      data.value = v;
      if (force || !saved || formNow() === saved) {
        Object.assign(form, { daily: v.settings.daily, dailyAt: v.settings.dailyAt, alertRisk: v.settings.alertRisk, alertLeak: v.settings.alertLeak,
          alertCert: v.settings.alertCert, alertRenew: v.settings.alertRenew, alertCloud: v.settings.alertCloud, alertBlock: v.settings.alertBlock });
        saved = formNow();
      }
      emit('unread', v.unread);
    }
    async function load() {
      try { take(await api('GET', '/api/notices')); error.value = ''; } catch (e) { error.value = e.message; }
    }
    // Marked read after a moment on the page, if still on it.
    async function markRead() {
      if (!props.active || !data.value || !data.value.unread) return;
      try {
        await api('POST', '/api/notices/read');
        emit('unread', 0);
        data.value.unread = 0;
        for (const n of data.value.notices || []) n.read = true;
      } catch { /* next time */ }
    }
    onMounted(async () => { await load(); if (props.active) setTimeout(markRead, 1500); });
    watch(() => props.active, async on => { if (on) { await load(); setTimeout(markRead, 1500); } });
    async function run(label, fn) {
      busy.value = label;
      try { await fn(); } catch (e) { notify(e.message, 'error'); } finally { busy.value = ''; }
    }
    const saveSettings = () => run('settings', async () => { take(await api('PUT', '/api/notices/settings', { ...form }), true); notify('已保存', 'ok'); });
    const saveHook = () => run('hook', async () => {
      take(await api('PUT', '/api/notices/webhook', { url: hook.url, secret: hook.secret }));
      hook.url = ''; hook.secret = ''; hook.editing = false;
      notify('推送地址已保存，可以点「发送测试」试一下', 'ok');
    });
    const clearHook = () => run('hook', async () => {
      if (!confirm('不再推送到这个地址？日报和提醒仍会保存在这一页。')) return;
      take(await api('PUT', '/api/notices/webhook', { url: '', secret: '' }));
    });
    const testHook = () => run('test', async () => { await api('POST', '/api/notices/test'); notify('测试消息已发送，去群里或手机上看看', 'ok'); });
    const reportNow = () => run('report', async () => { take(await api('POST', '/api/notices/report')); notify('日报已生成', 'ok'); });
    const needsSecret = computed(() => /\/robot\/send|\/open-apis\/bot\//.test(hook.url));
    const kindText = k => ({ report: '日报', alert: '提醒', test: '测试' }[k] || k);
    return { data, error, busy, form, hook, needsSecret, saveSettings, saveHook, clearHook, testHook, reportNow, kindText, whenText, load };
  },
  template: `
  <div>
    <div class="page-head"><p>每天的访问日报，以及需要你看一眼的提醒：新的高风险 IP、敏感文件被下载、证书快到期、自动封禁做了什么。都保存在这里，也可以推送到企业微信、钉钉、飞书群或者微信（Server酱）。</p></div>
    <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
    <template v-if="data">
      <div class="group-title">推送到</div>
      <div class="group notice-settings">
        <div class="row" v-if="data.settings.webhook && !hook.editing">
          <div class="grow"><div>{{ data.settings.webhookKind }}</div><div class="small tertiary mono-ish">{{ data.settings.webhook }}<span v-if="data.settings.hasSecret"> · 已设置加签密钥</span></div></div>
          <button @click="testHook" :disabled="!!busy"><span class="spinner inline" v-if="busy === 'test'"></span>发送测试</button>
          <button class="plain" @click="hook.editing = true">更换</button>
          <button class="plain destructive" @click="clearHook" :disabled="!!busy">不推送</button>
        </div>
        <template v-else>
          <div class="row form"><span class="k">推送地址</span><span class="v">
            <input v-model="hook.url" placeholder="粘贴群机器人的 Webhook 地址，或 Server酱的 SendKey 地址" autocomplete="off" spellcheck="false" aria-label="推送地址"></span></div>
          <div class="row form" v-if="needsSecret"><span class="k">加签密钥</span><span class="v">
            <input v-model="hook.secret" type="password" placeholder="机器人开了「加签」才填（SEC 开头）" autocomplete="off" aria-label="加签密钥"></span></div>
          <div class="row"><div class="grow small tertiary">
              企业微信：群设置 → 群机器人 → 添加，复制 Webhook 地址。钉钉：群设置 → 机器人 → 自定义，安全设置选「加签」。飞书：群设置 → 群机器人 → 自定义机器人。微信：在 Server酱官网拿到 SendKey，地址是 https://sctapi.ftqq.com/SendKey.send。</div>
            <button class="plain" v-if="hook.editing" @click="hook.editing = false">取消</button>
            <button class="primary" @click="saveHook" :disabled="!hook.url.trim() || !!busy">保存</button></div>
        </template>
      </div>

      <div class="group-title">发送什么</div>
      <div class="group notice-settings">
        <div class="row"><label class="check grow"><input type="checkbox" v-model="form.daily"> 每日日报：前一天的 PV、UV、IP 和变化，热门页面、地区，安全和证书情况</label>
          <input type="time" v-model="form.dailyAt" class="time-input" aria-label="日报时间" :disabled="!form.daily"></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertRisk"> 发现新的高风险 IP（还没有封禁的）</label></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertLeak"> 敏感文件（如 .env、数据库备份）被下载</label></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertCert"> 证书快到期、已过期或申请失败</label></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertRenew"> 云服务器或域名快到期又不会自动续费、账户欠费</label></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertCloud"> 腾讯云、阿里云云监控发出新的告警</label></div>
        <div class="row"><label class="check"><input type="checkbox" v-model="form.alertBlock"> 自动封禁和解封了 IP</label></div>
        <div class="row"><div class="grow small tertiary">提醒随统计每 20 分钟检查一次，同一个问题一周内只提醒一次（高风险 IP 和欠费一天）。日报在设定时间后的第一次检查时生成；Miao Panel 没开着就等下次打开。</div>
          <button @click="reportNow" :disabled="!!busy"><span class="spinner inline" v-if="busy === 'report'"></span>现在生成一份日报</button>
          <button class="primary" @click="saveSettings" :disabled="!!busy">保存</button></div>
      </div>

      <div class="group-title">消息</div>
      <div class="group" v-if="!data.notices.length"><div class="row secondary">还没有消息。</div></div>
      <article class="notice-item" v-for="n in data.notices" :key="n.id" :class="{ unread: !n.read }">
        <header><span class="tag" :class="n.kind === 'alert' ? 'warn' : 'on'">{{ kindText(n.kind) }}</span><b>{{ n.title }}</b>
          <span class="grow"></span><span class="small tertiary">{{ whenText(n.at) }}</span></header>
        <div class="notice-text small">{{ n.text.replace(/\\*\\*/g, '') }}</div>
        <div class="small" v-if="n.push" :class="n.push === 'ok' ? 'tertiary' : 'st-crit'">{{ n.push === 'ok' ? '已推送' : '推送失败：' + n.push }}</div>
      </article>
    </template>
  </div>`,
};


const app = createApp({
  setup() {
    const tab = ref('home');
    // On a phone the sidebar is a drawer behind the menu button.
    const navOpen = ref(false);
    const navEl = ref(null), navBtn = ref(null);
    watch(navOpen, open => {
      document.body.classList.toggle('nav-open', open);
      nextTick(() => { if (open && navEl.value) navEl.value.focus({ preventScroll: true }); });
    });
    function closeNav() {
      if (!navOpen.value) return;
      navOpen.value = false;
      if (navBtn.value && navBtn.value.getClientRects().length) navBtn.value.focus(); // shown only on phones
    }
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && navOpen.value) closeNav(); });
    const servers = ref([]);
    const selectedId = ref(null);
    const current = ref(null);
    const busy = ref(false);
    const busyText = ref('');
    const info = ref({});
    const ai = ref({ hasKey: false });
    const presets = ref([]);
    const aiForm = reactive({});
    const spend = ref({});
    const plans = ref([]);
    const audit = ref([]);
    const logView = ref('exec');
    const logFocus = ref(0);
    const showAdd = ref(false);
    const addForm = reactive({});
    const messages = ref([]);
    const conversationId = ref('');
    const convs = ref([]);
    const showConvs = ref(false);
    const draft = ref('');
    const chatBusy = ref(false);
    const msgBox = ref(null);
    let followChat = true;
    const op = reactive({ port: 0, host: '', apiKey: '', hasKey: false, info: '' });
    const bt = reactive({ port: 0, apiKey: '', hasKey: false, info: '' }); // 宝塔's API
    // Updates and the diagnostics bundle.
    const upd = reactive({ current: '', os: '', latest: null, newer: false, enabled: true, canApply: false, why: '', error: '', checkedAt: '', got: 0, size: 0 });
    const updApplying = ref('');
    // The release notes as plain lines: no Markdown marks, no blank runs.
    const updNotes = computed(() => {
      if (!upd.latest) return '';
      const out = [];
      for (let l of upd.latest.notes.split('\n')) {
        l = l.trim().replace(/^#+\s*/, '').replace(/^[-*]\s+/, '· ').replace(/\*\*|`/g, '');
        if (l || (out.length && out[out.length - 1])) out.push(l);
      }
      return out.slice(0, 12).join('\n').trim();
    });
    async function loadUpdate() { try { Object.assign(upd, await api('GET', '/api/update')); } catch { /* shown when checked */ } }
    async function checkUpdate() {
      await guarded('正在检查更新……', async () => {
        try { Object.assign(upd, await api('POST', '/api/update/check')); }
        finally { await loadUpdate(); }
        notify(upd.newer ? '有新版本 ' + upd.latest.version : '已经是最新版本');
      });
    }
    // Page data gathered ahead of time (设置 → 数据加载).
    const preload = reactive({ enabled: true, ranAt: '', running: false });
    async function loadPreload() { try { Object.assign(preload, await api('GET', '/api/preload')); } catch { /* the row stays as it was */ } }
    async function setPreload(on) { await guarded('', async () => { Object.assign(preload, await api('PUT', '/api/preload', { enabled: on })); }); }
    async function runPreload() {
      await guarded('', async () => { Object.assign(preload, await api('POST', '/api/preload/run')); });
      notify('正在后台加载各页面的数据');
      for (let i = 0; i < 60 && preload.running; i++) { await new Promise(r => setTimeout(r, 3000)); await loadPreload(); }
    }
    async function setUpdateCheck(on) { await guarded('', async () => { Object.assign(upd, await api('PUT', '/api/update/settings', { enabled: on })); }); }
    // One click: ask GitHub for the newest release first when that is not
    // known yet, then download it, check it and restart into it.
    async function applyUpdate() {
      if (!upd.newer) {
        await checkUpdate();
        if (!upd.newer) return;
      }
      if (!confirm(`更新到 ${upd.latest.version}？会从 GitHub 下载新版本、核对校验值后替换现在的程序，然后自动重新启动（大约几秒钟）。更新期间不能执行清单。`)) return;
      await guarded('正在开始更新……', async () => { Object.assign(upd, await api('POST', '/api/update/apply')); });
      if (!upd.applying) return;
      const from = upd.current;
      updApplying.value = '正在下载新版本，核对校验值后会替换程序并自动重新启动……';
      // Downloading takes a while on a slow line; then the program restarts.
      for (let i = 0; i < 1800 && updApplying.value; i++) {
        await new Promise(r => setTimeout(r, 2000));
        let v;
        try { v = await api('GET', '/api/update'); } catch {
          updApplying.value = window.MIAO_MODE === 'server' ? '正在重新启动，稍等几秒页面会自动刷新……' : '新版本已装好，Miao Panel 正在重新启动，会打开新的窗口，这个页面可以关掉。';
          continue;
        }
        if (v.current !== from) { location.reload(); return; }
        Object.assign(upd, v);
        if (v.applying && v.size) {
          const mb = n => (n / 1048576).toFixed(1);
          updApplying.value = `正在下载新版本 ${mb(v.got)} / ${mb(v.size)} MB，核对校验值后会替换程序并自动重新启动……`;
        }
        if (!v.applying) { updApplying.value = ''; if (v.error) notify(v.error, 'error'); }
      }
    }
    async function downloadDiagnostics() {
      await guarded('正在准备诊断包……', async () => {
        const r = await api('POST', '/api/diagnostics/link');
        const a = document.createElement('a');
        a.href = r.url; a.download = '';
        document.body.appendChild(a); a.click(); a.remove();
      });
    }
    const tc = reactive({ configured: false, hint: '', secretId: '', secretKey: '', info: '' });
    const ali = reactive({ configured: false, hint: '', id: '', secret: '', info: '' });
    const cf = reactive({ configured: false, hint: '', token: '', info: '' });
    const auditView = ref('audit');
    const auditSummary = reactive({ total: 0, crit: 0, warn: 0, info: 0 });
    const freeCmd = reactive({ enabled: false });
    async function loadFree() { Object.assign(freeCmd, await api('GET', '/api/settings/free-command')); }
    async function setFree(on) {
      if (on && !confirm('开启后，没有现成模板时 AI 可以现场编写命令。系统会替你检查、试运行、独立审查，并自动备份和设置 5 分钟保险，但做不到零风险。确定开启吗？')) return;
      await guarded(on ? '正在开启……' : '正在关闭……', async () => {
        Object.assign(freeCmd, await api('PUT', '/api/settings/free-command', { enabled: on }));
        notify(on ? '已开启 AI 自由命令' : '已关闭 AI 自由命令');
      });
    }
    const cloud = ref(null);          // Tencent Cloud instance behind the selected server
    const securityForm = reactive({ databaseApp: 'mysql', haloApp: 'halo', adminCidr: '' });
    const securityPlan = ref(null);
    async function proposeSecurity(op) {
      await guarded('正在核对安全配置……', async () => {
        securityPlan.value = await api('POST', `/api/servers/${selectedId.value}/security/plan`, { op, ...securityForm });
      });
    }
    function securityDone() { select(selectedId.value, true); }
    const cloudList = ref([]);        // instances offered when adding a server
    const cloudPick = ref('');
    const suggestions = [
      '服务器现在的整体状况怎么样？',
      '内存占用是不是太高了？',
      '帮我做一次安全体检',
      '网站打不开，帮我排查一下',
    ];

    async function guarded(text, fn) {
      busy.value = true; busyText.value = text;
      try { return await fn(); } catch (e) { notify(e.message, 'error'); } finally { busy.value = false; }
    }

    async function loadServers() { servers.value = await api('GET', '/api/servers'); }
    async function loadSpend() { spend.value = await api('GET', '/api/usage'); }
    async function loadAI() {
      ai.value = await api('GET', '/api/settings/ai');
      Object.assign(aiForm, ai.value, { apiKey: '' });
    }
    // select opens a server's page; stay only loads it, for the first one at
    // startup when you have already gone to another page.
    async function select(id, stay) {
      navOpen.value = false;
      if (!stay) tab.value = 'servers';
      if (selectedId.value !== id) { current.value = null; serverSitesRequest.value = null; serverSiteContext.value = ''; }
      selectedId.value = id;
      cloud.value = null;
      if (tc.configured) {
        api('GET', `/api/servers/${id}/cloud`).then(r => { if (selectedId.value === id) cloud.value = r.instance || null; }).catch(() => {});
      }
      // Another server may be picked while these load; its page wins.
      try {
        const prof = await api('GET', `/api/servers/${id}/profile`);
        if (selectedId.value !== id) return;
        current.value = prof;
        const installed = (prof.profile && prof.profile.panel && prof.profile.panel.apps) || [];
        const appName = key => { const entry = installed.find(x => x.toLowerCase().startsWith(key + '/')); return entry ? entry.split('/').slice(1).join('/') : ''; };
        securityForm.databaseApp = appName('mysql') || appName('mariadb') || securityForm.databaseApp;
        securityForm.haloApp = appName('halo') || securityForm.haloApp;
        if (prof.server.adapter === '1panel') {
          const o = await api('GET', `/api/servers/${id}/onepanel`);
          if (selectedId.value === id) Object.assign(op, o, { apiKey: '', info: '' });
        }
        if (prof.server.adapter === 'bt') {
          const o = await api('GET', `/api/servers/${id}/btpanel`);
          if (selectedId.value === id) Object.assign(bt, o, { apiKey: '', info: '' });
        }
      } catch (e) { if (selectedId.value === id) notify(e.message, 'error'); }
    }
    async function saveOnePanel() {
      await guarded('正在保存……', async () => {
        const saved = await api('PUT', `/api/servers/${selectedId.value}/onepanel`, { port: op.port, host: op.host, apiKey: op.apiKey });
        Object.assign(op, saved, { apiKey: '', info: '' });
        notify('已保存');
      });
    }
    async function saveBT() {
      await guarded('正在保存……', async () => {
        const saved = await api('PUT', `/api/servers/${selectedId.value}/btpanel`, { port: bt.port, apiKey: bt.apiKey });
        Object.assign(bt, saved, { apiKey: '', info: '' });
        notify('已保存，正在测试……');
        const r = await api('POST', `/api/servers/${selectedId.value}/btpanel/test`);
        bt.info = '连接成功：' + r.info;
      });
    }
    async function testBT() {
      await guarded('正在连接宝塔……', async () => {
        const r = await api('POST', `/api/servers/${selectedId.value}/btpanel/test`);
        bt.info = '连接成功：' + r.info;
        notify('宝塔接口可以正常使用');
      });
    }
    async function testOnePanel() {
      await guarded('正在连接 1Panel……', async () => {
        const r = await api('POST', `/api/servers/${selectedId.value}/onepanel/test`);
        op.info = '连接成功：' + r.info;
        notify('1Panel 接口可以正常使用');
      });
    }
    function setTencent(v) { Object.assign(tc, { configured: v.configured, hint: v.secretId || '', secretId: '', secretKey: '', info: '' }); }
    async function loadTencent() { setTencent(await api('GET', '/api/settings/tencent')); }
    async function saveTencent() {
      await guarded('正在保存……', async () => {
        setTencent(await api('PUT', '/api/settings/tencent', { secretId: tc.secretId, secretKey: tc.secretKey }));
        notify('已保存，正在测试……');
        await testTencent();
      });
    }
    async function testTencent() {
      await guarded('正在连接腾讯云……', async () => {
        const r = await api('POST', '/api/settings/tencent/test');
        tc.info = '连接成功：' + r.info;
        notify('腾讯云可以正常使用');
      });
    }
    async function clearTencent() {
      if (!confirm('确定要清除保存的腾讯云密钥吗？')) return;
      await guarded('正在清除……', async () => { setTencent(await api('DELETE', '/api/settings/tencent')); });
    }
    function setAliyun(v) { Object.assign(ali, { configured: v.configured, hint: v.accessKeyId || '', id: '', secret: '', info: '' }); }
    async function loadAliyun() { setAliyun(await api('GET', '/api/settings/aliyun')); }
    async function saveAliyun() {
      await guarded('正在保存……', async () => {
        setAliyun(await api('PUT', '/api/settings/aliyun', { accessKeyId: ali.id, accessKeySecret: ali.secret }));
        notify('已保存，正在测试……');
        await testAliyun();
      });
    }
    async function testAliyun() {
      await guarded('正在连接阿里云……', async () => {
        const r = await api('POST', '/api/settings/aliyun/test');
        ali.info = '连接成功：' + r.info;
        notify('阿里云可以正常使用');
      });
    }
    async function clearAliyun() {
      if (!confirm('确定要清除保存的阿里云 AccessKey 吗？')) return;
      await guarded('正在清除……', async () => { setAliyun(await api('DELETE', '/api/settings/aliyun')); });
    }
    function setCloudflare(v) { Object.assign(cf, { configured: !!v.configured, hint: v.token || '', token: '', info: '' }); }
    async function loadCloudflare() { setCloudflare(await api('GET', '/api/settings/cloudflare')); }
    async function saveCloudflare() {
      await guarded('正在保存……', async () => {
        setCloudflare(await api('PUT', '/api/settings/cloudflare', { token: cf.token.trim() }));
        notify('已保存，正在测试 Cloudflare 连接……');
        await testCloudflare();
      });
    }
    async function testCloudflare() {
      await guarded('正在连接 Cloudflare……', async () => {
        const r = await api('POST', '/api/settings/cloudflare/test');
        cf.info = '连接成功：' + r.info;
        notify('Cloudflare API Token 可以正常使用');
      });
    }
    async function clearCloudflare() {
      if (!confirm('确定要清除保存的 Cloudflare API Token 吗？')) return;
      await guarded('正在清除……', async () => {
        setCloudflare(await api('DELETE', '/api/settings/cloudflare'));
        Object.assign(auditSummary, { total: 0, crit: 0, warn: 0, info: 0 });
      });
    }
    function openAudit(view) {
      auditView.value = view || 'audit';
      go('audit');
    }
    function openCloudflareDNS(domain) {
      if (domain) setPref('miao.dnsDomain', 'cloudflare:' + domain);
      go('dns');
    }
    const seen = reactive({}); // pages opened at least once stay mounted
    const termRequest = ref(null);
    // The web edition's logged-in account.
    const me = window.MIAO_USER;
    async function logout() {
      try { await api('POST', '/api/auth/logout'); } catch { /* logged out anyway */ }
      location.reload();
    }
    // 玻璃拟态外观：半透明 + 背景模糊，接近 SwiftUI / visionOS 的材质感
    const glass = ref(document.documentElement.classList.contains('glass'));
    function toggleGlass() {
      glass.value = !glass.value;
      document.documentElement.classList.toggle('glass', glass.value);
      try { localStorage.setItem('miao.skin', glass.value ? 'glass' : 'classic'); } catch (e) { /* not kept */ }
    }
    // 紧凑显示：减少行高与内边距，一屏看更多；偏好存在 localStorage
    const compact = ref(document.documentElement.classList.contains('compact'));
    function toggleCompact() {
      compact.value = !compact.value;
      document.documentElement.classList.toggle('compact', compact.value);
      try { localStorage.setItem('miao.density', compact.value ? 'compact' : 'cozy'); } catch (e) { /* not kept */ }
    }
    function openTerminal(serverId) { termRequest.value = { serverId, at: Date.now() }; go('terminal'); }
    const filesRequest = ref(null);
    function openFiles(serverId, path) { filesRequest.value = { serverId, path, at: Date.now() }; go('files'); }
    const sitesRequest = ref(null);
    function openSite(serverId, siteId, section) { sitesRequest.value = { serverId, siteId, section, at: Date.now() }; go('sites'); }
    function newSite() { sitesRequest.value = { create: true, at: Date.now() }; go('sites'); }
    // 网站统计 shows the access logs or EdgeOne; remembered per viewer.
    const statsView = ref((() => { try { return localStorage.getItem('miao.statsView') || 'logs'; } catch { return 'logs'; } })());
    const statsSeen = reactive({ [statsView.value]: true });
    watch(statsView, v => { statsSeen[v] = true; try { localStorage.setItem('miao.statsView', v); } catch { /* not kept */ } });
    // The AI side panel: the same conversation, opened over any page with
    // ⌘J / Ctrl+J; a question asked there says which page it came from.
    const aiPanel = ref(false);
    const siteContext = ref(''), serverSiteContext = ref(''); // 网站管理's site, the workbench's
    const PAGE_NAMES = { home: '总览', chat: 'AI 助手', inbox: '待处理', certs: '证书', audit: '跨云体检', cdn: 'CDN', dns: '解析', storage: '存储', terminal: '终端', files: '文件', logs: '记录', settings: '设置', sites: '网站管理', cloud: '云服务器', monitor: '监控' };
    const pageContext = computed(() => {
      const t = tab.value;
      if (t === 'servers') {
        if (!current.value) return '服务器';
        if (serverTab.value === 'sites' && serverSiteContext.value) return serverSiteContext.value;
        const part = serverTab.value === 'overview' ? '' : (SERVER_TABS.find(x => x.id === serverTab.value) || { text: '' }).text;
        return '服务器 ' + current.value.server.name + (part ? ' · ' + part : '');
      }
      if (t === 'sites') return siteContext.value || '网站管理';
      if (t === 'stats') return statsView.value === 'eo' ? 'EdgeOne 实时统计' : statsView.value === 'baize' ? 'Baize 分析' : (visitSection.value === 'security' ? '访问统计 · 安全' : '访问统计');
      return PAGE_NAMES[t] || '';
    });
    function toggleAI(open) {
      if (tab.value === 'chat') return;
      aiPanel.value = open == null ? !aiPanel.value : open;
      if (aiPanel.value) nextTick(() => { const el = document.querySelector('.ai-host.panel textarea'); if (el) el.focus(); });
    }
    const palette = ref(false);
    const modKey = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl ';
    window.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'j' || e.key === 'J')) { e.preventDefault(); toggleAI(); }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); palette.value = !palette.value; }
      if (e.key === 'Escape' && aiPanel.value && !document.querySelector('.sheet-mask')) aiPanel.value = false;
    });
    watch(tab, t => { if (t === 'chat') aiPanel.value = false; if (t === 'settings') { loadUpdate(); loadPreload(); } });

    // 建议 and 通知 are parts of 待处理 now.
    const inboxFocus = ref(null);
    function openInbox(view) { inboxFocus.value = { view, at: Date.now() }; go('inbox'); }
    function go(id) {
      const apply = () => {
        if (id === 'plans' || id === 'notices') { inboxFocus.value = { view: id, at: Date.now() }; id = 'inbox'; }
        navOpen.value = false;
        tab.value = id;
        seen[id] = true;
        if (id === 'home') loadOverview();
        if (id === 'plans') api('GET', '/api/plans').then(v => { plans.value = v; }).catch(e => notify(e.message, 'error'));
        if (id === 'logs') loadAudit();
      };
      // 原生 View Transitions：支持的浏览器切页会有一段平滑过渡，不支持的直接切换
      if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        document.startViewTransition(apply);
      } else {
        apply();
      }
    }
    function loadAudit() { api('GET', '/api/audit').then(v => { audit.value = v; }).catch(e => notify(e.message, 'error')); }
    function openLog(id) { logView.value = 'exec'; logFocus.value = id; tab.value = 'logs'; }
    provide('openLog', openLog);
    provide('loadSpend', () => loadSpend().catch(() => {}));

    function openAdd() {
      navOpen.value = false;
      Object.assign(addForm, { name: '', host: '', port: 22, username: 'root', authKind: 'password', password: '', keyPath: '', keyText: '',
        keySource: info.value.mode === 'server' ? 'text' : 'path', keyPassphrase: '', instanceId: '', region: '' });
      showAdd.value = true;
      cloudPick.value = '';
      if (tc.configured) api('GET', '/api/tencent/servers').then(r => { cloudList.value = (r.servers || []).filter(s => s.publicIPs && s.publicIPs.length); }).catch(() => {});
    }
    // 添加 on the 云服务器 page: the add dialog, filled in from the instance.
    function addFromCloud(inst) {
      openAdd();
      // 阿里云 has no Tencent automation agent: connect over SSH.
      if (inst.provider === 'aliyun') {
        Object.assign(addForm, { name: inst.name, host: inst.publicIPs[0], username: 'root', instanceId: '', region: '', authKind: 'password' });
        return;
      }
      if (!cloudList.value.some(x => x.id === inst.id)) cloudList.value = [...cloudList.value, inst];
      cloudPick.value = inst.id;
      pickCloud();
    }
    function pickCloud() {
      const s = cloudList.value.find(x => x.id === cloudPick.value);
      if (!s) {
        Object.assign(addForm, { instanceId: '', region: '', authKind: addForm.authKind === 'tat' ? 'password' : addForm.authKind });
        return;
      }
      Object.assign(addForm, { name: s.name, host: s.publicIPs[0], username: /ubuntu/i.test(s.os) ? 'ubuntu' : 'root',
        instanceId: s.id, region: s.region, authKind: 'tat' });
    }
    // While an answer is still coming, the question waits in the box.
    function askAI(text) {
      draft.value = text; tab.value = 'chat';
      if (chatBusy.value) notify('AI 还在回答上一个问题，这个问题先放在输入框里，答完再发送');
      else newChat();
    }
    const daysTo = t => t ? Math.floor((new Date(t) - Date.now()) / 86400000) : null;
    async function addServer() {
      await guarded('正在添加并测试连接……', async () => {
        const body = { ...addForm };
        if (body.keySource === 'text' || info.value.mode === 'server') body.keyPath = ''; else body.keyText = '';
        const sv = await api('POST', '/api/servers', body);
        showAdd.value = false;
        await loadServers();
        await select(sv.id);
        try {
          const r = await api('POST', `/api/servers/${sv.id}/test`);
          notify(`连接成功：${r.output}`);
          await select(sv.id);
        } catch (e) { notify('已添加，但连接失败：' + e.message, 'error'); }
      });
    }
    async function testConn() {
      await guarded('正在测试连接……', async () => {
        const r = await api('POST', `/api/servers/${selectedId.value}/test`);
        notify(`连接成功：${r.output}`);
        await select(selectedId.value);
      });
    }
    async function discover() {
      await guarded('正在识别服务器环境（只读，大约十几秒）……', async () => {
        const id = selectedId.value;
        const prof = await api('POST', `/api/servers/${id}/discover`);
        if (selectedId.value === id) current.value = prof;
        await loadServers();
        notify('识别完成');
      });
    }
    async function removeServer() {
      // The name and the id come from the same place, the selected server.
      const id = selectedId.value, sv = servers.value.find(x => x.id === id);
      if (!sv || !confirm(`确定要从 Miao Panel 里删除「${sv.name}」吗？\n只是不再管理，不会影响服务器本身。`)) return;
      await guarded('正在删除……', async () => {
        await api('DELETE', `/api/servers/${id}`);
        current.value = null; selectedId.value = null;
        await loadServers();
        if (servers.value.length) await select(servers.value[0].id, tab.value !== 'servers');
      });
    }
    function askAbout() {
      draft.value = `帮我分析一下「${current.value.server.name}」这台服务器的状况，有没有需要处理的问题？`;
      tab.value = 'chat';
    }

    async function loadConvs() {
      try { convs.value = await api('GET', '/api/conversations'); } catch (e) { notify(e.message, 'error'); }
    }
    function viewMessage(m) {
      if (m.role !== 'assistant') return { id: m.id, role: m.role, text: m.text };
      return { id: m.id, role: 'assistant', text: m.text, steps: m.steps || [], usage: m.usage, cost: m.cost, currency: m.currency, plans: m.plans || [] };
    }
    async function openConv(id) {
      if (chatBusy.value) return;
      try {
        const c = await api('GET', `/api/conversations/${encodeURIComponent(id)}`);
        messages.value = c.messages.map(viewMessage);
        conversationId.value = c.id;
        showConvs.value = false;
        followChat = true;
        scrollChat();
      } catch (e) { notify(e.message, 'error'); }
    }
    async function deleteConv(c) {
      if (!confirm(`确定要删除对话「${c.title || '新对话'}」吗？\n里面生成过的清单仍然保留在「建议」里。`)) return;
      try {
        await api('DELETE', `/api/conversations/${encodeURIComponent(c.id)}`);
        if (c.id === conversationId.value) newChat();
        await loadConvs();
      } catch (e) { notify(e.message, 'error'); }
    }
    // The answer being streamed: its text so far, what the AI is looking
    // up (steps, and remarks it made between lookups) and its thinking.
    const live = ref(null);
    let controller = null;
    function onChatEvent(lv, e) {
      const findStep = state => lv.steps.find(s => s.kind === 'tool' && s.tool === e.tool && s.state === state);
      // Text written before a lookup was a remark on the way; it goes
      // above the lookup, in order.
      const toNote = () => {
        if (lv.text.trim()) lv.steps.push({ kind: 'note', text: lv.text });
        lv.text = '';
      };
      switch (e.type) {
        case 'start': conversationId.value = e.conversationId; break;
        case 'thinking': lv.thinking += e.text; if (!lv.text) lv.phase = 'think'; break;
        case 'text': lv.text += e.text; lv.phase = 'answer'; break;
        case 'reset': lv.text = ''; break;
        case 'round': toNote(); lv.thinking = ''; lv.phase = 'wait'; break;
        case 'prepare': toNote(); lv.steps.push({ kind: 'tool', tool: e.tool, args: '', state: 'prepare' }); lv.phase = 'tool'; break;
        case 'tool': {
          const st = findStep('prepare');
          if (st) Object.assign(st, { args: e.args, state: 'run' });
          else { toNote(); lv.steps.push({ kind: 'tool', tool: e.tool, args: e.args, state: 'run' }); }
          lv.phase = 'tool';
          break;
        }
        case 'tool_done': {
          const st = findStep('run');
          if (st) Object.assign(st, { state: e.error ? 'err' : 'ok', error: e.error || '' });
          lv.phase = 'wait';
          break;
        }
      }
    }
    const liveStatus = computed(() => {
      const lv = live.value;
      if (!lv) return '';
      if (lv.stopping) return '正在停止……';
      const busy = [...lv.steps].reverse().find(s => s.kind === 'tool' && (s.state === 'run' || s.state === 'prepare'));
      if (busy) return `正在${toolName(busy.tool)}……`;
      if (lv.phase === 'answer') return '';
      return lv.steps.length ? '正在整理查到的数据……' : '正在思考……';
    });
    const thinkTail = t => { const s = (t || '').replace(/\s+/g, ' ').trim(); return s.length > 140 ? '…' + s.slice(-140) : s; };
    function onChatScroll() {
      const b = msgBox.value;
      if (b) followChat = b.scrollHeight - b.scrollTop - b.clientHeight <= 4;
    }
    // A stream that ended without "done" (stopped, or the connection
    // dropped) still keeps what was shown.
    function keepLive(lv) {
      const steps = lv.steps.filter(s => s.kind === 'tool' && s.state !== 'prepare')
        .map(s => ({ tool: s.tool, args: s.args, output: '', error: s.error || '' }));
      if (lv.text || steps.length) messages.value.push({ role: 'assistant', text: lv.text, steps });
    }
    async function send() {
      const text = draft.value.trim();
      if (!text || chatBusy.value) return;
      messages.value.push({ role: 'user', text });
      draft.value = '';
      chatBusy.value = true;
      const lv = reactive({ text: '', thinking: '', steps: [], phase: 'wait', stopping: false });
      live.value = lv;
      controller = new AbortController();
      followChat = true;
      scrollChat();
      let final = null;
      try {
        const res = await fetch('/api/chat/stream', {
          method: 'POST', credentials: 'same-origin', signal: controller.signal,
          headers: { 'X-Miao': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: conversationId.value, message: text, page: aiPanel.value && tab.value !== 'chat' ? pageContext.value : '' }),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          throw new Error(d.error || `请求失败（${res.status}）`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            let e;
            try { e = JSON.parse(line); } catch { continue; }
            if (e.type === 'done') final = e.reply;
            else onChatEvent(lv, e);
          }
          scrollChat();
        }
        if (!final) throw new Error('连接中断了，回答没有完整收到');
        const r = final;
        if (r.conversationId) conversationId.value = r.conversationId;
        const reply = r.reply || {};
        if (reply.text || (reply.steps && reply.steps.length) || (r.plans && r.plans.length) || !r.error)
          messages.value.push({ role: 'assistant', text: reply.text || '', steps: reply.steps || [], usage: reply.usage, cost: r.cost, currency: r.currency, plans: r.plans || [] });
        if (r.error) messages.value.push({ role: 'error', text: r.error });
      } catch (e) {
        keepLive(lv);
        messages.value.push({ role: 'error', text: e.name === 'AbortError' ? '已停止回答' : e.message });
      } finally {
        live.value = null;
        controller = null;
        chatBusy.value = false;
        loadSpend().catch(() => {});
        loadConvs();
        scrollChat();
      }
    }
    // Stops the answer on the server, which then sends what it has; if that
    // does not work, stops listening.
    async function stopAnswer() {
      const lv = live.value, ctl = controller;
      if (!lv || lv.stopping) return;
      lv.stopping = true;
      let stopped = false;
      if (conversationId.value) {
        try { stopped = (await api('POST', '/api/chat/stop', { conversationId: conversationId.value })).stopped; } catch { /* fall back below */ }
      }
      if (!stopped) ctl && ctl.abort();
      else setTimeout(() => { if (controller === ctl && ctl) ctl.abort(); }, 5000);
    }
    // Enter sends, but not while an input method (e.g. Chinese pinyin) is composing.
    function onEnter(e) {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      send();
    }
    function newChat() { messages.value = []; conversationId.value = ''; showConvs.value = false; }
    // Today: 14:05; yesterday: 昨天 14:05; earlier: 9月24日.
    function relTime(t) {
      if (!t) return '';
      const d = new Date(t), now = new Date();
      const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      if (d.toDateString() === now.toDateString()) return hm;
      const y = new Date(now); y.setDate(now.getDate() - 1);
      if (d.toDateString() === y.toDateString()) return '昨天 ' + hm;
      return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    }
    function scrollChat() { nextTick(() => { if (followChat && msgBox.value) msgBox.value.scrollTop = msgBox.value.scrollHeight; }); }

    function applyPreset() {
      const pr = presets.value.find(p => p.id === aiForm.presetId);
      if (!pr) return;
      Object.assign(aiForm, { kind: pr.kind, baseUrl: pr.baseUrl, model: pr.model, inputPrice: pr.inputPrice, cachedPrice: pr.cachedPrice,
        outputPrice: pr.outputPrice, currency: pr.currency, echoReasoning: pr.echoReasoning, fallbackModel: pr.fallbackModel || '', name: pr.name, note: pr.note });
    }
    async function saveAI() {
      await guarded('正在保存……', async () => {
        const saved = await api('PUT', '/api/settings/ai', { ...aiForm });
        ai.value = saved;
        Object.assign(aiForm, saved, { apiKey: '' });
        conversationId.value = '';
        notify('已保存');
      });
    }
    async function testAI() {
      await guarded('正在测试 AI 模型……', async () => {
        const r = await api('POST', '/api/settings/ai/test');
        notify(`AI 模型可以正常使用，它回复：${r.reply}`);
      });
    }

    const p = computed(() => current.value && current.value.profile);
    const dockerText = computed(() => {
      const d = p.value && p.value.docker;
      if (!d || !d.status) return '未知';
      if (d.status === 'no') return '没有安装';
      if (d.status === 'unreachable') return '已安装，但服务没有运行';
      return `${d.status}，${(d.containers || []).length} 个容器`;
    });
    const spendText = computed(() => {
      const parts = Object.entries(spend.value || {}).map(([cur, v]) => money(v, cur));
      return parts.length ? parts.join(' + ') : '¥0';
    });
    const presetNote = computed(() => {
      const pr = presets.value.find(x => x.id === aiForm.presetId);
      return pr ? pr.note : '';
    });

    function money(v, cur) {
      const sym = cur === 'USD' ? '$' : '¥';
      if (!v) return sym + '0';
      return sym + (v < 0.01 ? v.toFixed(4) : v.toFixed(2));
    }
    const mb = v => v >= 1024 ? (v / 1024).toFixed(1) + ' GB' : (v || 0) + ' MB';
    const meterClass = v => v >= 90 ? 'crit' : v >= 80 ? 'warn' : '';
    const adapterName = a => ({ '1panel': '1Panel', bt: '宝塔', linux: '纯 Linux' }[a] || '未识别');
    const fmtTime = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '';
    const serverName = id => id === 0 ? '腾讯云' : (servers.value.find(s => s.id === id) || { name: `服务器 ${id}` }).name;
    const planName = pl => planPlace(pl, servers.value);
    const toolName = t => ({ list_servers: '查看服务器列表', get_server_profile: '读取服务器画像', refresh_server_profile: '重新识别服务器',
      run_check: '执行只读检查', propose_plan: '生成修改清单', tencent_dns: '查询 DNSPod 解析', tencent_eo: '查询 EdgeOne',
      tencent_servers: '查询腾讯云服务器', tencent_server_detail: '查看腾讯云服务器详情', tencent_eo_analytics: '分析网站访问数据',
      certificates: '查看 HTTPS 证书', tencent_eo_security: '查看 EdgeOne 安全防护', panel_websites: '查看 1Panel 网站',
      site_visits: '统计网站访问日志', panel_website: '查看网站配置', panel_backups: '查看网站备份', panel_databases: '查看数据库',
      monitor_status: '查看监控', cloud_account: '查看云账号', cdn_domains: '查看 CDN', cloud_alarms: '查看云监控告警',
      recent_changes: '查看操作记录', reminders: '查看通知', miao_panel: '查看 Miao Panel 状态', blocked_ips: '查看封禁的 IP',
      server_files: '读取服务器文件', aliyun_dns: '查询阿里云解析', aliyun_cdn: '查询阿里云 CDN', aliyun_servers: '查询阿里云服务器',
      tencent_cos: '查询对象存储', cloudflare_zones: '查询 Cloudflare 站点', cloudflare_dns: '查询 Cloudflare 解析',
      cloudflare_waf_rules: '查看 Cloudflare 防火墙规则', audit_cross_cloud: '跨云与源站联合安全体检',
      preview_site_migration: '跨机站点迁移只读预检' }[t] || t);
    // What a lookup is about, in a few words: the server, domain, checks.
    function toolDetail(tool, args) {
      let a;
      try { a = JSON.parse(args || '{}'); } catch { return ''; }
      if (!a || typeof a !== 'object') return '';
      const parts = [];
      if (a.server_id != null) parts.push(serverName(a.server_id));
      for (const k of ['domain', 'site', 'zone', 'instance', 'title']) if (a[k]) parts.push(String(a[k]));
      if (a.days) parts.push(a.days === 1 ? '今天' : `${a.days} 天`);
      if (Array.isArray(a.checks) && a.checks.length) parts.push(a.checks.join('、'));
      return parts.join(' · ');
    }
    const actorName = a => ({ user: '你', ai: 'AI', system: '系统', auto: '自动' }[a] || a);
    const actionName = a => ({ 'server.add': '添加服务器', 'server.delete': '删除服务器', 'server.test': '测试连接', 'server.discover': '识别环境',
      'server.hostkey.recorded': '记录服务器指纹', 'settings.ai': '修改 AI 设置', 'settings.baize': '修改 Baize 连接', 'ai.chat': 'AI 对话', 'plan.propose': 'AI 生成清单',
      'plan.execute': '执行清单', 'plan.step': '执行步骤', 'plan.undo': '撤销步骤', 'exec.rollback': '回滚', 'onepanel.settings': '修改 1Panel 接口设置', 'btpanel.settings': '修改宝塔接口设置',
      'settings.tencent': '修改腾讯云密钥', 'settings.aliyun': '修改阿里云密钥', 'settings.cloudflare': '修改 Cloudflare Token',
      'terminal.open': '打开终端', 'terminal.close': '关闭终端', 'settings.autoblock': '修改自动封禁', 'settings.notices': '修改通知设置',
      'settings.webhook': '修改推送地址', 'visits.judge': 'AI 研判 IP',
      'auth.setup': '创建管理员账号', 'auth.login': '登录', 'auth.fail': '登录失败', 'auth.password': '修改密码', 'auth.reset': '命令行重设密码', 'auth.totp': '两步验证',
      'auth.methods': '修改登录方式', 'auth.scope': '修改验证码发送范围', 'auth.bind': '绑定邮箱或手机号', 'auth.code': '发送登录验证码', 'settings.mail': '修改发信邮箱', 'settings.sms': '修改短信设置',
      'cos.upload': '上传到存储桶', 'cos.mkdir': '存储桶新建文件夹', 'cos.delete': '删除存储桶文件', 'cos.rename': '存储桶文件改名', 'cos.link': '生成存储桶文件链接' }[a] || a);
    // Unread notices, for the sidebar; checked every minute.
    const unread = ref(0);
    const loadUnread = () => api('GET', '/api/notices/unread').then(v => { unread.value = v.unread; }).catch(() => {});
    setInterval(() => { if (document.visibilityState === 'visible' && tab.value !== 'notices' && tab.value !== 'inbox') loadUnread(); }, 60000);
    // The overview: how each server is doing, and the counts in the sidebar.
    const overview = ref(null);
    const loadOverview = () => api('GET', '/api/overview').then(v => { overview.value = v; unread.value = v.unread; }).catch(() => {});
    setInterval(() => { if (document.visibilityState === 'visible') loadOverview(); }, 120000);
    const inboxCount = computed(() => (overview.value ? overview.value.pending : 0) + unread.value);
    const serverState = id => overview.value && overview.value.servers.find(x => x.id === id);
    // Websites and servers the monitoring finds down now.
    const monitorDown = computed(() => ((overview.value && overview.value.todo) || []).filter(t => t.kind === 'monitor' && t.level === 'crit').length);
    const serverDot = id => ({ ok: 'good', warn: 'warn', crit: 'crit' }[(serverState(id) || {}).level] || 'off');
    function serverMeta(s) {
      const o = serverState(s.id);
      const kind = adapterName(s.adapter);
      if (!o) return kind + ' · ' + s.host;
      if (o.level === 'warn' || o.level === 'crit') return kind + ' · ' + o.note;
      if (o.memPct != null) return kind + ' · 内存 ' + o.memPct + '%';
      return kind + ' · ' + (o.note || s.host);
    }
    // The server workbench's tab; the 网站 tab stays open once shown.
    const serverTab = ref('overview');
    const seenServerSites = ref(false);
    watch(serverTab, t => { if (t === 'sites') seenServerSites.value = true; });
    const serverSitesRequest = ref(null);
    function openServerSite(siteId) {
      serverTab.value = 'sites';
      serverSitesRequest.value = { serverId: selectedId.value, siteId };
    }
    function serverStateText(id) {
      const o = serverState(id);
      if (!o || o.level === 'unknown') return '还没有识别';
      return { ok: '运行正常', warn: '需要注意', crit: '有严重问题' }[o.level] || '';
    }
    // The line of facts under the server's name.
    const serverFacts = computed(() => {
      const c = current.value;
      if (!c) return [];
      const x = c.profile, k = cloud.value, out = [];
      if (x && x.os) out.push({ k: '系统', v: x.os });
      if (x) out.push({ k: '面板', v: adapterName(x.adapter) + (x.panel && x.panel.version ? ' ' + x.panel.version : '') });
      const spec = [];
      if (k) spec.push(k.cpu + ' 核', k.memoryGB + ' GB 内存', k.diskGB + ' GB 硬盘');
      else if (x) {
        if (x.cpuCores) spec.push(x.cpuCores + ' 核');
        if (x.memory && x.memory.totalMB) spec.push(gbText(x.memory.totalMB) + ' 内存');
        const d = (x.disks || []).find(d => d.mount === '/');
        if (d) spec.push(d.size + ' 硬盘');
      }
      if (spec.length) out.push({ k: '配置', v: spec.join(' · ') });
      if (k) out.push({ k: '位置', v: (k.kind === 'lighthouse' ? '腾讯云轻量' : '腾讯云 CVM') + ' · ' + k.regionName });
      out.push({ k: 'IP', v: c.server.host });
      if (k && k.expiredTime) {
        const d = daysTo(k.expiredTime);
        out.push({ k: '到期', v: new Date(k.expiredTime).toLocaleDateString('zh-CN') + (d < 30 ? (d < 0 ? '（已过期）' : `（还剩 ${d} 天）`) : ''), warn: d < 15 });
      }
      return out;
    });
    // 云服务 › 云服务器, opened on one instance.
    const cloudRequest = ref(null);
    function openCloud(c) { cloudRequest.value = { region: c.region, id: c.id }; go('cloud'); }
    // 网站 › 访问统计 and 安全, 云服务 › EdgeOne: parts of the statistics page.
    const visitSection = ref(pref('miao.visitSection', 'overview'));
    const statsRequest = ref(null);
    function openStats(view, section) {
      statsView.value = view;
      if (section) { visitSection.value = section; statsRequest.value = { section, at: Date.now() }; }
      go('stats');
    }

    onMounted(async () => {
      try {
        info.value = await api('GET', '/api/info');
        presets.value = await api('GET', '/api/ai/presets');
        await Promise.all([loadServers(), loadAI(), loadSpend(), loadConvs(), loadTencent(), loadAliyun().catch(() => {}), loadCloudflare().catch(() => {}), loadFree(), loadUnread(), loadOverview()]);
        if (convs.value.length) await openConv(convs.value[0].id);
        if (servers.value.length) await select(servers.value[0].id, tab.value !== 'servers');
      } catch (e) { notify(e.message, 'error'); }
    });

    return {
      tab, go, navOpen, navEl, navBtn, closeNav, servers, selectedId, current, p, busy, busyText, toast, info, ai, presets, aiForm, presetNote,
      spendText, plans, audit, logView, logFocus, loadAudit, openLog, showAdd, addForm, messages, draft, chatBusy, msgBox, suggestions,
      select, openAdd, addServer, testConn, discover, removeServer, askAbout, send, onEnter, onChatScroll, newChat, applyPreset, saveAI, testAI,
      convs, showConvs, conversationId, openConv, deleteConv, relTime,
      op, saveOnePanel, testOnePanel, bt, saveBT, testBT, upd, updApplying, updNotes, checkUpdate, setUpdateCheck, applyUpdate, preload, setPreload, runPreload, downloadDiagnostics,
      tc, saveTencent, testTencent, clearTencent, ali, saveAliyun, testAliyun, clearAliyun, cf, saveCloudflare, testCloudflare, clearCloudflare,
      auditView, auditSummary, openAudit, openCloudflareDNS,
      freeCmd, setFree, seen, statsView, statsSeen, termRequest, openTerminal, filesRequest, openFiles, sitesRequest, openSite, newSite, unread, me, logout, compact, toggleCompact, glass, toggleGlass,
      overview, loadOverview, inboxCount, inboxFocus, openInbox, aiPanel, toggleAI, pageContext, siteContext, serverSiteContext, palette, modKey, serverDot, serverMeta, visitSection, statsRequest, openStats,
      cloud, cloudList, cloudPick, pickCloud, askAI, securityForm, securityPlan, proposeSecurity, securityDone,
      monitorDown, SERVER_TABS, serverTab, seenServerSites, serverSitesRequest, openServerSite, serverStateText, serverFacts, cloudRequest, openCloud, addFromCloud,
      dockerText, money, mb, meterClass, adapterName,
      fmtTime, serverName, planName, toolName, toolDetail, actorName, actionName, md, live, liveStatus, thinkTail, stopAnswer,
    };
  },
});

app.component('plan-card', PlanCard);
app.component('fresh-note', FreshNote);
app.component('exec-log', ExecLog);
app.component('line-chart', LineChart);
app.component('eo-stats', EoStats);
app.component('notice-page', NoticePage);
app.component('visit-stats', VisitStats);
app.component('baize-stats', BaizeStats);
app.component('rank-list', RankList);
app.component('terminal-page', TerminalPage);
app.component('cert-page', CertPage);
app.component('dns-page', DnsPage);
app.component('site-page', SitePage);
app.component('home-page', HomePage);
app.component('server-ring', ServerRing);
app.component('server-overview', ServerOverview);
app.component('server-apps', ServerApps);
app.component('cloud-page', CloudPage);
app.component('cdn-page', CdnPage);
app.component('eo-protect', EoProtect);
app.component('monitor-page', MonitorPage);
app.component('command-palette', CommandPalette);
app.component('inbox-page', InboxPage);
app.component('eo-cache-form', EoCacheForm);
app.component('storage-page', StoragePage);
app.component('file-page', FilePage);
app.component('ui-icon', UiIcon);
app.component('miao-logo', MiaoLogo);
app.component('account-panel', AccountPanel);
app.component('cloudflare-zones-panel', CloudflareZonesPanel);
app.component('cloud-audit-page', CloudAuditPage);
app.component('site-migration-wizard', SiteMigrationWizard);
window.app = app;

// The web edition shows the login page until someone is logged in; the
// desktop goes straight in.
(async () => {
  let state = { mode: 'desktop' };
  try { state = await api('GET', '/api/auth/state'); } catch { /* an older desktop build */ }
  window.MIAO_MODE = state.mode;
  window.MIAO_USER = state.user || null;
  if (state.install) {
    const el = document.getElementById('app');
    el.className = '';
    const wizard = createApp(InstallApp, { state });
    wizard.component('ui-icon', UiIcon);
    wizard.component('miao-logo', MiaoLogo);
    wizard.mount(el);
    return;
  }
  if (state.mode === 'server' && !state.user) {
    const el = document.getElementById('app');
    el.className = '';
    const login = createApp(LoginApp, { state });
    login.component('ui-icon', UiIcon);
    login.component('miao-logo', MiaoLogo);
    login.mount(el);
    return;
  }
  app.mount('#app');
})();
