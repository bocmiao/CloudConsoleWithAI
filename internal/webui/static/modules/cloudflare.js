/* Cloudflare Zone posture management: SSL/TLS modes, Always Use HTTPS, Orange/Grey proxy ratio, and 1-click Cache Purge. */
import { api, notify, setPref } from './api-client.js';

const { ref, reactive, computed, watch } = Vue;

export const CF_SSL_MODES = [
  { id: 'strict', label: 'Strict（严格加密）', badge: 'Strict', cls: 'on', desc: '全程 TLS 加密并严格校验源站证书（推荐：源站已安装有效证书或 Cloudflare Origin CA 证书）' },
  { id: 'full', label: 'Full（完全加密）', badge: 'Full', cls: 'info', desc: '回源使用 HTTPS:443，但不校验源站证书颁发机构（兼容自签证书）' },
  { id: 'flexible', label: 'Flexible（灵活回源）', badge: 'Flexible', cls: 'warn', desc: '访客到边缘走 HTTPS，但回源走明文 HTTP:80（若源站开启强制 HTTPS 会立即触发重定向死循环！）' },
  { id: 'off', label: 'Off（关闭 HTTPS）', badge: 'Off', cls: 'crit', desc: '关闭边缘 HTTPS，所有 https:// 访问将被拒绝或降级' },
];

export function cfSslMeta(mode) {
  return CF_SSL_MODES.find(m => m.id === mode) || { id: mode || 'unknown', label: mode || '未知', badge: mode || '—', cls: 'off', desc: '' };
}

export const CloudflareZonesPanel = {
  props: { configured: Boolean, active: Boolean },
  emits: ['settings', 'dns', 'ask', 'changed'],
  setup(props, { emit }) {
    const zones = ref([]);
    const loading = ref(false);
    const error = ref('');
    const search = ref('');
    const plan = ref(null);
    const planning = ref(false);
    const formError = ref('');

    const sslSheet = reactive({ open: false, zone: null, mode: 'strict' });
    const purgeSheet = reactive({ open: false, zone: null, purgeAll: false, text: '' });

    async function load() {
      if (!props.configured) { zones.value = []; return; }
      loading.value = true; error.value = '';
      try {
        zones.value = await api('GET', '/api/cloudflare/zones') || [];
      } catch (e) { error.value = e.message; }
      finally { loading.value = false; }
    }

    watch(() => [props.active, props.configured], ([on, cfg]) => {
      if (on && cfg) load();
    }, { immediate: true });

    const shown = computed(() => {
      const q = search.value.trim().toLowerCase();
      return zones.value.filter(z => !q || z.name.toLowerCase().includes(q) || (z.plan || '').toLowerCase().includes(q));
    });

    const stats = computed(() => {
      const list = zones.value;
      return {
        total: list.length,
        strict: list.filter(z => z.ssl === 'strict').length,
        risky: list.filter(z => z.ssl === 'flexible' || z.ssl === 'off').length,
        proxied: list.reduce((s, z) => s + (z.proxiedRecords || 0), 0),
        records: list.reduce((s, z) => s + (z.totalRecords || 0), 0),
      };
    });

    function openSSL(z) {
      formError.value = '';
      Object.assign(sslSheet, { open: true, zone: z, mode: z.ssl || 'strict' });
    }
    async function submitSSL() {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/cloudflare/plan', {
          op: 'ssl_mode',
          domain: sslSheet.zone.name,
          mode: sslSheet.mode,
        });
        sslSheet.open = false;
      } catch (e) { formError.value = e.message; }
      finally { planning.value = false; }
    }

    async function toggleAlwaysHTTPS(z) {
      planning.value = true;
      try {
        plan.value = await api('POST', '/api/cloudflare/plan', {
          op: 'always_https',
          domain: z.name,
          enabled: !z.alwaysUseHttps,
        });
      } catch (e) { notify(e.message, 'error'); }
      finally { planning.value = false; }
    }

    function openPurge(z) {
      formError.value = '';
      Object.assign(purgeSheet, { open: true, zone: z, purgeAll: false, text: '' });
    }
    const purgeLines = computed(() => purgeSheet.text.split(/[\n,，\s]+/).map(x => x.trim()).filter(Boolean));
    async function submitPurge() {
      planning.value = true; formError.value = '';
      try {
        plan.value = await api('POST', '/api/cloudflare/plan', {
          op: 'cache_purge',
          domain: purgeSheet.zone.name,
          purgeAll: purgeSheet.purgeAll,
          targets: purgeSheet.purgeAll ? [] : purgeLines.value,
        });
        purgeSheet.open = false;
      } catch (e) { formError.value = e.message; }
      finally { planning.value = false; }
    }

    function openDNS(z) {
      setPref('miao.dnsDomain', 'cloudflare:' + z.name);
      emit('dns', z.name);
    }

    function planDone() {
      load();
      emit('changed');
    }

    const proxyPct = z => z.totalRecords > 0 ? Math.round((z.proxiedRecords / z.totalRecords) * 100) : 0;

    return {
      CF_SSL_MODES, cfSslMeta, zones, shown, stats, loading, error, search,
      plan, planning, formError, sslSheet, purgeSheet, purgeLines,
      load, openSSL, submitSSL, toggleAlwaysHTTPS, openPurge, submitPurge, openDNS, planDone, proxyPct,
    };
  },
  template: `
  <div class="cf-zones">
    <div class="group" v-if="!configured">
      <div class="row">
        <ui-icon name="cloud" class="lg" style="color: var(--cf-orange)"></ui-icon>
        <div class="grow">
          <b>尚未配置 Cloudflare API Token</b>
          <div class="small secondary">在「设置 → Cloudflare」填写最小权限 API Token 后，可在此管理所有 Cloudflare 站点的 SSL/TLS 模式、橙云/灰云代理和边缘缓存。</div>
        </div>
        <button class="primary" @click="$emit('settings')">去设置 Cloudflare</button>
      </div>
    </div>

    <template v-else>
      <div class="tiles four" v-if="zones.length">
        <div class="tile"><div class="label"><ui-icon name="globe"></ui-icon>接入站点</div><div class="value num">{{ stats.total }}</div><div class="sub">Cloudflare Zones</div></div>
        <div class="tile"><div class="label"><ui-icon name="lock"></ui-icon>Strict 严格加密</div><div class="value num">{{ stats.strict }}</div><div class="sub">全程校验证书</div></div>
        <div class="tile"><div class="label"><ui-icon name="warn"></ui-icon>需关注 SSL 模式</div><div class="value num" :class="{'st-warn-text': stats.risky > 0}">{{ stats.risky }}</div><div class="sub">Flexible 或 Off</div></div>
        <div class="tile"><div class="label"><ui-icon name="cloud"></ui-icon>橙云代理记录</div><div class="value num">{{ stats.proxied }}<small class="tertiary" style="font-size:14px"> / {{ stats.records }}</small></div><div class="sub">隐藏真实源站 IP</div></div>
      </div>

      <div class="stat-bar" style="margin: 16px 0">
        <span class="small secondary" v-if="zones.length">共 <b class="num">{{ zones.length }}</b> 个 Cloudflare 站点 · 所有变更均生成可回滚确认清单</span>
        <span class="small secondary" v-else>管理 Cloudflare 边缘 SSL、橙云代理与缓存清理</span>
        <span class="grow"></span>
        <input type="search" v-model="search" class="cdn-search" placeholder="搜索站点域名" aria-label="搜索 Cloudflare 站点" autocomplete="off" spellcheck="false" v-if="zones.length > 2" @keydown.esc="search = ''">
        <button class="plain" @click="load" :disabled="loading"><ui-icon name="refresh"></ui-icon>刷新</button>
      </div>

      <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
      <div class="notice" v-if="loading && !zones.length"><span class="spinner"></span>正在读取 Cloudflare 站点与 SSL 设置……</div>
      <div class="group" v-if="!loading && !error && !zones.length">
        <div class="row secondary">这个 Cloudflare Token 还没有可访问的站点，请检查 Token 的 Zone 权限范围。</div>
      </div>

      <div class="cf-grid" v-if="shown.length">
        <section class="card cf-zone-card" v-for="z in shown" :key="z.id">
          <header class="card-head">
            <span class="cf-cloud-dot" :class="z.paused ? 'grey' : 'orange'" :title="z.paused ? '已暂停代理' : 'Cloudflare 边缘活跃'"></span>
            <div class="grow">
              <div class="cf-zone-title">
                <b>{{ z.name }}</b>
                <span class="tag">{{ z.plan || 'Free' }}</span>
                <span class="tag warn" v-if="z.paused">已暂停</span>
                <span class="tag warn" v-else-if="z.status !== 'active'">{{ z.status }}</span>
              </div>
              <div class="small tertiary mono" v-if="z.nameServers && z.nameServers.length">NS: {{ z.nameServers.join(', ') }}</div>
            </div>
            <span class="cf-ssl-badge" :class="'cf-ssl-' + cfSslMeta(z.ssl).cls" @click="openSSL(z)" role="button" tabindex="0" title="点击切换 SSL/TLS 模式">
              <ui-icon name="lock"></ui-icon>SSL: {{ cfSslMeta(z.ssl).badge }}
            </span>
          </header>

          <div class="cf-zone-body">
            <div class="cf-kv-row">
              <span class="secondary">橙云代理覆盖</span>
              <span class="num"><b>{{ z.proxiedRecords }}</b> / {{ z.totalRecords }} 条记录（{{ proxyPct(z) }}%）</span>
            </div>
            <div class="cf-proxy-bar"><div :style="{ width: proxyPct(z) + '%' }"></div></div>

            <div class="cf-facts-row small">
              <span><span class="tertiary">始终 HTTPS：</span><b :class="z.alwaysUseHttps ? 'st-ok' : 'secondary'">{{ z.alwaysUseHttps ? '已开启' : '未开启' }}</b></span>
              <span v-if="z.minTlsVersion"><span class="tertiary">最低 TLS：</span><b class="mono">{{ z.minTlsVersion }}</b></span>
              <span v-if="z.universalSsl != null"><span class="tertiary">边缘证书：</span><b>{{ z.universalSsl ? 'Universal SSL' : '已关闭' }}</b></span>
            </div>
            <div class="small st-warn-text" v-if="z.ssl === 'flexible'" style="margin-top: 8px">
              提示：Flexible 模式使用明文 HTTP 回源，若源站开启强制 HTTPS 会导致重定向死循环，建议升级为 Strict。
            </div>
            <div class="small st-crit-text" v-else-if="z.ssl === 'off'" style="margin-top: 8px">
              警告：SSL 模式为 Off，访客无法使用 HTTPS 访问该站点！
            </div>
            <div class="small st-warn-text" v-if="z.settingsError" style="margin-top: 6px">{{ z.settingsError }}</div>
          </div>

          <footer class="cf-zone-foot">
            <button class="plain small" @click="openDNS(z)"><ui-icon name="globe"></ui-icon>解析记录</button>
            <button class="plain small" @click="openSSL(z)" :disabled="planning"><ui-icon name="lock"></ui-icon>SSL 模式</button>
            <button class="plain small" @click="toggleAlwaysHTTPS(z)" :disabled="planning">{{ z.alwaysUseHttps ? '关闭强制 HTTPS' : '开启始终 HTTPS' }}</button>
            <span class="grow"></span>
            <button class="small" @click="openPurge(z)" :disabled="planning"><ui-icon name="refresh"></ui-icon>清缓存</button>
          </footer>
        </section>
      </div>
    </template>

    <!-- SSL Mode Switch Sheet -->
    <div class="sheet-mask" v-if="sslSheet.open" @click.self="sslSheet.open = false">
      <div class="sheet" role="dialog" aria-label="切换 Cloudflare SSL/TLS 模式">
        <h2>SSL/TLS 加密模式 · {{ sslSheet.zone.name }}</h2>
        <p>控制访客到 Cloudflare 边缘、以及 Cloudflare 到你源站服务器之间的加密校验策略。执行后支持一键撤销。</p>
        <div class="group">
          <label class="row check cf-mode-opt" v-for="m in CF_SSL_MODES" :key="m.id">
            <input type="radio" v-model="sslSheet.mode" :value="m.id">
            <span class="grow">
              <b>{{ m.label }}</b>
              <span class="tag" :class="m.cls" style="margin-left: 6px" v-if="sslSheet.zone.ssl === m.id">当前</span>
              <span class="small secondary block">{{ m.desc }}</span>
            </span>
          </label>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions">
          <button @click="sslSheet.open = false">取消</button>
          <button class="primary" @click="submitSSL" :disabled="planning || sslSheet.mode === sslSheet.zone.ssl">{{ planning ? '正在生成……' : '生成修改清单' }}</button>
        </div>
      </div>
    </div>

    <!-- Cache Purge Sheet -->
    <div class="sheet-mask" v-if="purgeSheet.open" @click.self="purgeSheet.open = false">
      <div class="sheet" role="dialog" aria-label="清理 Cloudflare 缓存">
        <h2>清理边缘缓存 · {{ purgeSheet.zone.name }}</h2>
        <p>网站更新了脚本、样式或图片但访客仍看到旧版本时，让全球 Cloudflare 边缘节点重新向源站拉取最新文件。</p>
        <div class="group">
          <div class="row form"><span class="k">清理范围</span><span class="v">
            <span class="segmented">
              <button :class="{on: !purgeSheet.purgeAll}" @click="purgeSheet.purgeAll = false">按网址刷新（推荐）</button>
              <button :class="{on: purgeSheet.purgeAll}" @click="purgeSheet.purgeAll = true">清理全站缓存</button>
            </span>
          </span></div>
          <div class="row stack" v-if="!purgeSheet.purgeAll">
            <textarea v-model="purgeSheet.text" rows="4" spellcheck="false" autocapitalize="off" aria-label="要刷新的网址"
              :placeholder="'每行一个网址或路径，例如\\n/style.css\\nhttps://' + purgeSheet.zone.name + '/index.html'"></textarea>
            <span class="small tertiary">直接写 / 开头的相对路径会自动补全为 https://{{ purgeSheet.zone.name }}</span>
          </div>
          <div class="row small secondary" v-else>
            <ui-icon name="warn" class="st-warn"></ui-icon>
            <span class="grow">将清除 {{ purgeSheet.zone.name }} 下所有静态缓存，短时间内回源请求会增加，不会中断网站访问。</span>
          </div>
        </div>
        <div class="notice" v-if="formError"><ui-icon name="alert" class="st-crit"></ui-icon>{{ formError }}</div>
        <div class="sheet-actions">
          <button @click="purgeSheet.open = false">取消</button>
          <button class="primary" @click="submitPurge" :disabled="planning || (!purgeSheet.purgeAll && !purgeLines.length)">{{ planning ? '正在生成……' : '生成清理清单' }}</button>
        </div>
      </div>
    </div>

    <!-- Confirmation Checklist -->
    <div class="sheet-mask" v-if="plan" @click.self="plan = null">
      <div class="sheet plan-sheet" role="dialog" aria-label="Cloudflare 确认清单">
        <h2>{{ plan.title }}</h2>
        <p>核对无误后勾选并执行；可撤销操作支持一键恢复原状。</p>
        <plan-card :plan="plan" server-name="Cloudflare" @done="planDone"></plan-card>
        <div class="sheet-actions"><button @click="plan = null">关闭</button></div>
      </div>
    </div>
  </div>`,
};
