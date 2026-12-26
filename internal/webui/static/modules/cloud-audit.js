/* Cross-Cloud & Origin Joint Posture Audit workspace (Cloudflare + Tencent EdgeOne/DNSPod + Aliyun + 1Panel/Baota/Linux). */
import { api, notify, whenText, planPlace } from './api-client.js';

const { ref, computed, watch } = Vue;

export const AUDIT_RULE_LABELS = {
  CF_FLEXIBLE_REDIRECT_LOOP: 'Flexible 无限重定向死循环',
  CF_FLEXIBLE_FAKE_HTTPS: 'Flexible 伪 HTTPS 明文回源',
  CF_STRICT_ORIGIN_CERT_INVALID: 'Strict 源站证书失效 (525/526)',
  CF_SSL_OFF: '边缘 SSL/TLS 加密已关闭',
  DNS_ORIGIN_IP_LEAK: '灰云/旁路解析暴露真实源站 IP',
  REALIP_MISSING_OR_SPOOFABLE: 'Nginx 访客真实 IP 缺失或可伪造',
  ORIGIN_PORT_BLOCKED_BY_CLOUD_FW: '源站云防火墙拦截回源端口 (522)',
};

const PROVIDER_LABELS = {
  cloudflare: 'Cloudflare',
  edgeone: '腾讯云 EdgeOne',
  dnspod: '腾讯云 DNSPod',
  alidns: '阿里云云解析',
  tencent: '腾讯云',
  aliyun: '阿里云',
  multi: '跨云联合',
};

const EVIDENCE_KEY_LABELS = {
  zone: '站点',
  zoneId: 'Zone ID',
  sslMode: 'SSL 模式',
  cloudflareSsl: 'Cloudflare SSL',
  originProtocol: '回源协议',
  record: '触发域名',
  host: '域名',
  origin: '源站地址',
  originIp: '泄露源站 IP',
  originRedirect: '源站跳转指令',
  originProblem: '源站证书问题',
  cloudflareError: '边缘报错码',
  leakingRecord: '暴露记录',
  leakingType: '记录类型',
  dnsProvider: 'DNS 服务商',
  protectedHosts: '受保护域名',
  unencryptedOriginHosts: '明文回源域名',
  nginxDirective: '风险配置',
  proxiedDomains: '关联代理域名',
  cloudProvider: '云厂商',
  instanceId: '云实例 ID',
  region: '地域',
  blockedPorts: '被拦截端口',
  proxiedCount: '代理记录数',
};

export const CloudAuditPage = {
  props: {
    active: Boolean,
    cloudflare: Boolean,
    tencent: Boolean,
    aliyun: Boolean,
    servers: { type: Array, default: () => [] },
    initialView: { type: String, default: 'audit' },
  },
  emits: ['settings', 'dns', 'server', 'ask', 'summary'],
  setup(props, { emit }) {
    const view = ref(props.initialView || 'audit');
    watch(() => props.initialView, v => { if (v) view.value = v; });

    const report = ref(null);
    const loading = ref(false);
    const error = ref('');
    const domainFilter = ref('');
    const sevFilter = ref('all'); // all, crit, warn
    const proposingKey = ref('');
    const plan = ref(null);

    const anySource = computed(() => props.cloudflare || props.tencent || props.aliyun || props.servers.length > 0);

    async function runAudit() {
      loading.value = true; error.value = '';
      try {
        const q = domainFilter.value.trim() ? '?domain=' + encodeURIComponent(domainFilter.value.trim()) : '';
        const r = await api('GET', '/api/cloud/audit' + q);
        report.value = r;
        emit('summary', r.summary || { total: 0, crit: 0, warn: 0, info: 0 });
      } catch (e) { error.value = e.message; }
      finally { loading.value = false; }
    }

    watch(() => props.active, on => {
      if (on && view.value === 'audit' && !report.value && !loading.value) runAudit();
    }, { immediate: true });
    watch(view, v => {
      if (v === 'audit' && !report.value && !loading.value) runAudit();
    });

    const findings = computed(() => {
      const list = (report.value && report.value.findings) || [];
      if (sevFilter.value === 'all') return list;
      return list.filter(f => f.severity === sevFilter.value);
    });
    const critFindings = computed(() => findings.value.filter(f => f.severity === 'crit'));
    const warnFindings = computed(() => findings.value.filter(f => f.severity !== 'crit'));

    function evidenceList(ev) {
      if (!ev || typeof ev !== 'object') return [];
      const out = [];
      for (const [k, v] of Object.entries(ev)) {
        if (v == null || v === '' || k === 'serverId' || k === 'alwaysUseHttps' || k === 'mode') continue;
        const val = Array.isArray(v) ? v.join('、') : String(v);
        if (!val) continue;
        out.push({ k: EVIDENCE_KEY_LABELS[k] || k, v: val });
      }
      return out.slice(0, 6);
    }

    const findingKey = (f, idx) => `${f.code}|${f.domain}|${f.serverId || 0}|${idx}`;

    async function proposeFix(f, key) {
      proposingKey.value = key;
      try {
        plan.value = await api('POST', '/api/cloud/audit/plan', {
          code: f.code,
          domain: f.domain,
          title: f.title,
          detail: f.detail,
          serverId: f.serverId || 0,
          remediations: f.remediations || [],
        });
      } catch (e) { notify(e.message, 'error'); }
      finally { proposingKey.value = ''; }
    }

    function askFinding(f) {
      emit('ask', `跨云联合体检在域名 ${f.domain} 发现了「${f.title}」（规则 ${f.code}）：${f.detail}。请帮我结合当前源站和云端配置核实影响，并给出最稳妥的处理方案。`);
    }

    function askAll() {
      emit('ask', '帮我执行一次完整的跨云 SSL / DNS / WAF / Real-IP 联合安全巡检（调用 audit_cross_cloud），按严重程度解读所有隐患并给出修复清单。');
    }

    const planServerLabel = computed(() => plan.value ? planPlace(plan.value, props.servers) : '');
    function onPlanDone() { runAudit(); }

    return {
      AUDIT_RULE_LABELS, PROVIDER_LABELS, view, report, loading, error,
      domainFilter, sevFilter, findings, critFindings, warnFindings, anySource,
      proposingKey, plan, planServerLabel,
      runAudit, evidenceList, findingKey, proposeFix, askFinding, askAll, onPlanDone, whenText,
    };
  },
  template: `
  <div class="audit-page">
    <div class="audit-top-bar">
      <span class="segmented" role="tablist" aria-label="跨云工作台">
        <button role="tab" :aria-selected="view === 'audit'" :class="{on: view === 'audit'}" @click="view = 'audit'">
          跨云与源站联合体检
          <span class="badge crit" v-if="report && report.summary && report.summary.crit">{{ report.summary.crit }}</span>
        </button>
        <button role="tab" :aria-selected="view === 'zones'" :class="{on: view === 'zones'}" @click="view = 'zones'">
          Cloudflare 边缘站点
        </button>
      </span>
      <div class="audit-providers small">
        <span class="prov-pill" :class="{on: cloudflare}" @click="!cloudflare && $emit('settings')" :title="cloudflare ? 'Cloudflare 已连接' : '点击去设置 Cloudflare'">
          <span class="sdot" :class="cloudflare ? 'good' : 'off'"></span>Cloudflare
        </span>
        <span class="prov-pill" :class="{on: tencent}" @click="!tencent && $emit('settings')" :title="tencent ? '腾讯云已连接' : '点击去设置腾讯云'">
          <span class="sdot" :class="tencent ? 'good' : 'off'"></span>腾讯云 / EdgeOne
        </span>
        <span class="prov-pill" :class="{on: aliyun}" @click="!aliyun && $emit('settings')" :title="aliyun ? '阿里云已连接' : '点击去设置阿里云'">
          <span class="sdot" :class="aliyun ? 'good' : 'off'"></span>阿里云
        </span>
        <span class="prov-pill" :class="{on: servers.length > 0}">
          <span class="sdot" :class="servers.length ? 'good' : 'off'"></span>源站 {{ servers.length }} 台
        </span>
      </div>
    </div>

    <cloudflare-zones-panel v-if="view === 'zones'" :configured="cloudflare" :active="active && view === 'zones'"
      @settings="$emit('settings')" @dns="d => $emit('dns', d)" @ask="t => $emit('ask', t)" @changed="runAudit"></cloudflare-zones-panel>

    <template v-else>
      <div class="page-head">
        <p>把 Cloudflare、腾讯云 EdgeOne / DNSPod / 云防火墙、阿里云 DNS / 安全组与 1Panel / 宝塔 / Linux 源站配置放在一起联合比对，提前揪出<b>无限重定向死循环</b>、<b>522 / 525 / 526 回源故障</b>、<b>灰云源站 IP 泄露</b>与<b>访客真实 IP 伪造漏洞</b>。</p>
      </div>

      <div class="group" v-if="!anySource">
        <div class="row">
          <ui-icon name="shield-check" class="lg" style="color: var(--accent)"></ui-icon>
          <div class="grow">
            <b>先连接云账号和源站服务器</b>
            <div class="small secondary">在「设置」里配置 Cloudflare、腾讯云或阿里云密钥，并添加你的 1Panel / 宝塔服务器，即可做跨层联合诊断。</div>
          </div>
          <button class="primary" @click="$emit('settings')">去设置</button>
        </div>
      </div>

      <template v-else>
        <div class="tiles four" v-if="report">
          <div class="tile">
            <div class="label"><ui-icon name="globe"></ui-icon>已巡检站点</div>
            <div class="value num">{{ report.zonesChecked }}</div>
            <div class="sub">源站服务器 {{ report.serversChecked }} 台</div>
          </div>
          <div class="tile">
            <div class="label"><ui-icon name="alert"></ui-icon>严重故障隐患</div>
            <div class="value num" :class="{'st-crit-text': report.summary.crit > 0}">{{ report.summary.crit }}</div>
            <div class="sub">死循环 / 522 / 525 / 526 / 无加密</div>
          </div>
          <div class="tile">
            <div class="label"><ui-icon name="warn"></ui-icon>安全风险警告</div>
            <div class="value num" :class="{'st-warn-text': report.summary.warn > 0}">{{ report.summary.warn }}</div>
            <div class="sub">源站 IP 泄露 / 伪 HTTPS / Real-IP</div>
          </div>
          <div class="tile">
            <div class="label"><ui-icon name="shield-check"></ui-icon>整体态势</div>
            <div class="value" :class="report.summary.crit ? 'st-crit-text' : report.summary.warn ? 'st-warn-text' : 'st-ok'">
              {{ report.summary.crit ? '需立即修复' : report.summary.warn ? '建议加固' : '全部健康' }}
            </div>
            <div class="sub">检查于 {{ whenText(report.checkedAt) }}</div>
          </div>
        </div>

        <div class="stat-bar" style="margin: 16px 0">
          <span class="segmented" role="group" aria-label="严重程度筛选">
            <button :class="{on: sevFilter === 'all'}" @click="sevFilter = 'all'">全部<span class="badge" v-if="report && report.summary.total">{{ report.summary.total }}</span></button>
            <button :class="{on: sevFilter === 'crit'}" @click="sevFilter = 'crit'">严重<span class="badge crit" v-if="report && report.summary.crit">{{ report.summary.crit }}</span></button>
            <button :class="{on: sevFilter === 'warn'}" @click="sevFilter = 'warn'">警告<span class="badge" v-if="report && report.summary.warn">{{ report.summary.warn }}</span></button>
          </span>
          <label class="field">
            <span>域名</span>
            <input type="search" v-model="domainFilter" placeholder="全部域名（回车筛选）" aria-label="按域名筛选体检" autocomplete="off" spellcheck="false" @keydown.enter="runAudit" @keydown.esc="domainFilter = ''; runAudit()">
          </label>
          <span class="grow"></span>
          <button @click="runAudit" :disabled="loading"><ui-icon name="refresh"></ui-icon>{{ loading ? '正在联合巡检……' : '重新体检' }}</button>
          <button class="primary" @click="askAll"><ui-icon name="sparkles"></ui-icon>让 AI 深度解读</button>
        </div>

        <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>
        <div class="notice" v-if="loading && !report"><span class="spinner"></span>正在跨云读取边缘 SSL、DNS 记录、云防火墙与源站 Nginx/面板配置……</div>

        <div class="notice" v-for="n in (report && report.notes) || []" :key="n">
          <ui-icon name="info"></ui-icon><span class="grow small">{{ n }}</span>
        </div>

        <!-- Clean Pass Banner -->
        <section class="card audit-pass-card" v-if="report && !loading && !report.findings.length">
          <div class="audit-pass-body">
            <div class="audit-pass-icon"><ui-icon name="shield-check" class="lg"></ui-icon></div>
            <div class="grow">
              <h3>7 类跨云与源站配置隐患全部通过检查</h3>
              <p class="small secondary">已交叉核验边缘 SSL/TLS 加密模式、源站 HTTPS 证书覆盖与有效期、跳转防环策略、灰云/旁路 DNS 源站 IP 暴露面、Nginx 真实访客 IP 还原与云防火墙回源端口放行状态，未发现冲突或泄露。</p>
            </div>
          </div>
        </section>

        <div class="group" v-else-if="report && report.findings.length && !findings.length">
          <div class="row secondary">当前筛选条件下没有对应的体检项。<button class="link small" @click="sevFilter = 'all'">查看全部 {{ report.findings.length }} 项</button></div>
        </div>

        <!-- Severity-Grouped Findings: Critical first, then Warning -->
        <template v-for="grp in [{ id: 'crit', label: '严重隐患 · 会导致网站打不开、报错或明文裸奔', items: critFindings }, { id: 'warn', label: '安全警告 · 存在绕过 WAF 或链路窃听/伪造风险', items: warnFindings }]" :key="grp.id">
          <template v-if="grp.items.length">
            <div class="group-title">{{ grp.label }}（{{ grp.items.length }}）</div>
            <article class="card audit-card" :class="'sev-' + f.severity" v-for="(f, idx) in grp.items" :key="findingKey(f, idx)">
              <header class="audit-card-head">
                <span class="audit-sev-pill" :class="f.severity">{{ f.severity === 'crit' ? '严重' : '警告' }}</span>
                <div class="grow">
                  <div class="audit-title">{{ f.title }}</div>
                  <div class="audit-meta small">
                    <span class="tag mono">{{ f.code }}</span>
                    <span>{{ AUDIT_RULE_LABELS[f.code] || f.code }}</span>
                    <span class="tertiary">·</span>
                    <span>{{ PROVIDER_LABELS[f.provider] || f.provider }}</span>
                    <span class="tertiary">·</span>
                    <b class="mono">{{ f.domain }}</b>
                    <template v-if="f.serverId">
                      <span class="tertiary">·</span>
                      <button class="link small" @click="$emit('server', f.serverId)">源站 {{ f.serverName || ('#' + f.serverId) }}</button>
                    </template>
                  </div>
                </div>
              </header>

              <div class="audit-card-body">
                <p class="audit-detail">{{ f.detail }}</p>

                <div class="audit-evidence" v-if="evidenceList(f.evidence).length">
                  <span class="ev-chip" v-for="ev in evidenceList(f.evidence)" :key="ev.k">
                    <span class="tertiary">{{ ev.k }}：</span><span class="mono">{{ ev.v }}</span>
                  </span>
                </div>

                <div class="audit-rems" v-if="f.remediations && f.remediations.length">
                  <div class="small secondary" style="font-weight: 600; margin-bottom: 4px">将生成的安全修复步骤（支持核对与一键回滚）：</div>
                  <div class="audit-rem-item small" v-for="(r, ri) in f.remediations" :key="ri">
                    <span class="step-idx num">{{ ri + 1 }}</span>
                    <span class="grow">{{ r.summary }}</span>
                    <code class="mono tertiary">{{ r.capability }}</code>
                  </div>
                </div>
              </div>

              <footer class="audit-card-foot">
                <button class="plain small" @click="askFinding(f)"><ui-icon name="sparkles"></ui-icon>问 AI 详情</button>
                <span class="grow"></span>
                <button v-if="f.remediations && f.remediations.length" class="primary"
                  @click="proposeFix(f, findingKey(f, idx))" :disabled="!!proposingKey">
                  <ui-icon name="bolt"></ui-icon>{{ proposingKey === findingKey(f, idx) ? '正在生成清单……' : '一键生成修复清单' }}
                </button>
              </footer>
            </article>
          </template>
        </template>
      </template>

      <div class="sheet-mask" v-if="plan" @click.self="plan = null">
        <div class="sheet plan-sheet" role="dialog" aria-label="跨云体检修复清单">
          <h2>{{ plan.title }}</h2>
          <p>勾选需要执行的修复步骤，确认后安全执行；可回滚步骤支持一键撤销。</p>
          <plan-card :plan="plan" :server-name="planServerLabel" @done="onPlanDone"></plan-card>
          <div class="sheet-actions"><button @click="plan = null">关闭</button></div>
        </div>
      </div>
    </template>
  </div>`,
};
