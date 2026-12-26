/* Cross-Panel Site Migration Wizard: Baota / 1Panel -> Target 1Panel preflight, staged provisioning, and zero-downtime DNS/CDN cutover with 1-click Undo. */
import { api, notify } from './api-client.js';

const { ref, reactive, computed, watch } = Vue;

const ADAPTER_LABEL = { bt: '宝塔面板', '1panel': '1Panel', linux: 'Linux' };
const LEVEL_BADGE = { ok: ['on', '通过'], warn: ['warn', '注意'], crit: ['crit', '阻塞'], info: ['info', '提示'] };

export const SiteMigrationWizard = {
  props: {
    open: Boolean,
    servers: { type: Array, default: () => [] },
    panelServers: { type: Array, default: () => [] },
    initialSourceId: { type: Number, default: 0 },
    initialDomain: { type: String, default: '' },
  },
  emits: ['close', 'done', 'server'],
  setup(props, { emit }) {
    const form = reactive({
      sourceServerId: 0,
      targetServerId: 0,
      domain: '',
      targetType: 'auto',
      targetProxy: '',
      issueCert: true,
      includeCutover: true,
    });

    const loading = ref(false);
    const proposing = ref(false);
    const error = ref('');
    const preflight = ref(null);
    const plan = ref(null);

    const targetCandidates = computed(() => props.servers.filter(s => s.adapter === '1panel' && s.id !== form.sourceServerId));
    const sourceSites = computed(() => {
      const ps = (props.panelServers || []).find(s => s.id === form.sourceServerId);
      return (ps && ps.sites) || [];
    });

    function initForm() {
      error.value = '';
      preflight.value = null;
      plan.value = null;
      const btOrFirst = props.servers.find(s => s.id === props.initialSourceId)
        || props.servers.find(s => s.adapter === 'bt')
        || props.servers[0];
      form.sourceServerId = btOrFirst ? btOrFirst.id : 0;
      const dst = props.servers.find(s => s.adapter === '1panel' && s.id !== form.sourceServerId);
      form.targetServerId = dst ? dst.id : 0;
      form.domain = props.initialDomain || '';
      if (!form.domain && sourceSites.value.length) {
        form.domain = sourceSites.value[0].domain;
      }
      form.targetType = 'auto';
      form.targetProxy = '';
      form.issueCert = true;
      form.includeCutover = true;
    }

    watch(() => props.open, on => { if (on) initForm(); }, { immediate: true });
    watch(() => form.sourceServerId, () => {
      if (form.targetServerId === form.sourceServerId) {
        const dst = targetCandidates.value[0];
        form.targetServerId = dst ? dst.id : 0;
      }
      if (!props.initialDomain && sourceSites.value.length && !sourceSites.value.some(x => x.domain === form.domain)) {
        form.domain = sourceSites.value[0].domain;
      }
      preflight.value = null;
      plan.value = null;
    });

    const canRun = computed(() => form.sourceServerId > 0 && form.targetServerId > 0 && form.sourceServerId !== form.targetServerId && form.domain.trim().includes('.'));

    function payload(dryRun) {
      return {
        sourceServerId: form.sourceServerId,
        targetServerId: form.targetServerId,
        domain: form.domain.trim(),
        targetType: form.targetType,
        targetProxy: form.targetType === 'proxy' ? form.targetProxy.trim() : '',
        issueCert: form.issueCert,
        includeCutover: form.includeCutover,
        dryRun,
      };
    }

    async function runPreflight() {
      if (!canRun.value) return;
      loading.value = true; error.value = ''; plan.value = null;
      try {
        const res = await api('POST', '/api/sites/migrate-plan', payload(true));
        preflight.value = res.preflight;
      } catch (e) { error.value = e.message; }
      finally { loading.value = false; }
    }

    async function createMigrationPlan() {
      if (!canRun.value) return;
      proposing.value = true; error.value = '';
      try {
        const res = await api('POST', '/api/sites/migrate-plan', payload(false));
        preflight.value = res.preflight;
        plan.value = res.plan || null;
        if (plan.value) notify('迁移与切流清单已生成，请分阶段勾选执行');
      } catch (e) { error.value = e.message; }
      finally { proposing.value = false; }
    }

    async function copyCmd(cmd) {
      try {
        await navigator.clipboard.writeText(cmd);
        notify('验证命令已复制');
      } catch {
        notify(cmd);
      }
    }

    const targetServerName = computed(() => {
      const sv = props.servers.find(s => s.id === form.targetServerId);
      return sv ? sv.name : '目标 1Panel 服务器';
    });

    function adapterText(a) { return ADAPTER_LABEL[a] || a || '未识别'; }
    function badgeOf(lv) { return LEVEL_BADGE[lv] || ['info', lv]; }

    return {
      form, loading, proposing, error, preflight, plan,
      targetCandidates, sourceSites, canRun, targetServerName,
      runPreflight, createMigrationPlan, copyCmd, adapterText, badgeOf,
    };
  },
  template: `
  <div class="sheet-mask" v-if="open" @click.self="$emit('close')">
    <div class="sheet mig-sheet" role="dialog" aria-label="跨机站点无痛迁移向导">
      <div class="mig-head">
        <div class="grow">
          <h2>宝塔 → 1Panel · 跨机站点无痛迁移与切流向导</h2>
          <p class="small secondary">只读预检源站配置与跨云 SSL 防环风险 → 在目标 1Panel 对齐建站与证书 → 本地冒烟验证通过后一键切换 Cloudflare / EdgeOne / DNSPod 解析（支持秒级撤销回滚旧源站）。</p>
        </div>
        <button class="plain icon-only" @click="$emit('close')" title="关闭" aria-label="关闭迁移向导"><ui-icon name="close"></ui-icon></button>
      </div>

      <div class="group" v-if="servers.length < 2 || !targetCandidates.length">
        <div class="row">
          <ui-icon name="info" class="lg" style="color: var(--accent)"></ui-icon>
          <div class="grow">
            <b>跨机迁移需要至少 1 台源服务器和 1 台目标 1Panel 服务器</b>
            <div class="small secondary">请先添加目标 1Panel 服务器并完成「识别环境」与「1Panel 接口」密钥配置。</div>
          </div>
        </div>
      </div>

      <template v-else>
        <div class="group">
          <div class="row form">
            <span class="k">源服务器（迁出）</span>
            <span class="v">
              <select v-model.number="form.sourceServerId" aria-label="源服务器">
                <option v-for="s in servers" :key="s.id" :value="s.id">{{ s.name }} · {{ adapterText(s.adapter) }}（{{ s.host }}）</option>
              </select>
            </span>
          </div>
          <div class="row form">
            <span class="k">迁移站点域名</span>
            <span class="v mig-domain-pick">
              <input v-model="form.domain" placeholder="例如 blog.example.com" aria-label="迁移站点域名" autocapitalize="off" spellcheck="false" @keydown.enter="runPreflight">
              <div class="mig-site-chips" v-if="sourceSites.length">
                <span class="small tertiary">源站网站：</span>
                <button v-for="st in sourceSites.slice(0, 8)" :key="st.id" type="button" class="chip small"
                  :class="{on: form.domain === st.domain}" @click="form.domain = st.domain">{{ st.domain }}</button>
              </div>
            </span>
          </div>
          <div class="row form">
            <span class="k">目标服务器（迁入）</span>
            <span class="v">
              <select v-model.number="form.targetServerId" aria-label="目标 1Panel 服务器">
                <option v-for="s in targetCandidates" :key="s.id" :value="s.id">{{ s.name }} · 1Panel（{{ s.host }}）</option>
              </select>
            </span>
          </div>
          <div class="row form">
            <span class="k">目标建站类型</span>
            <span class="v">
              <span class="segmented wrap">
                <button type="button" :class="{on: form.targetType === 'auto'}" @click="form.targetType = 'auto'">自动匹配源站</button>
                <button type="button" :class="{on: form.targetType === 'proxy'}" @click="form.targetType = 'proxy'">反向代理（容器/应用）</button>
                <button type="button" :class="{on: form.targetType === 'static'}" @click="form.targetType = 'static'">静态网站目录</button>
              </span>
            </span>
          </div>
          <div class="row form" v-if="form.targetType === 'proxy'">
            <span class="k">目标后端地址</span>
            <span class="v">
              <input v-model="form.targetProxy" placeholder="留空沿用源站反代地址，或填如 http://127.0.0.1:8090" aria-label="目标后端地址" autocapitalize="off" spellcheck="false">
            </span>
          </div>
          <label class="row check">
            <input type="checkbox" v-model="form.issueCert">
            <span class="grow">自动在目标 1Panel 匹配或签发 HTTPS 证书（自动识别 Cloudflare Flexible / EdgeOne HTTP 回源防重定向死循环）</span>
          </label>
          <label class="row check">
            <input type="checkbox" v-model="form.includeCutover">
            <span class="grow">在清单末尾附带 DNS / CDN 切流步骤（自动记录旧源站 IP 快照，可先建站验证、后勾选切流，随时一键回滚）</span>
          </label>
        </div>

        <div class="mig-actions-bar">
          <button @click="runPreflight" :disabled="!canRun || loading || proposing">
            <ui-icon name="shield-check"></ui-icon>{{ loading ? '正在只读预检……' : '1. 运行迁移只读预检' }}
          </button>
          <button class="primary" @click="createMigrationPlan" :disabled="!canRun || loading || proposing || (preflight && !preflight.ready)">
            <ui-icon name="switch"></ui-icon>{{ proposing ? '正在生成清单……' : '2. 生成分阶段迁移与切流清单' }}
          </button>
        </div>

        <div class="notice" v-if="error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ error }}</div>

        <!-- Preflight Report -->
        <template v-if="preflight">
          <div class="mig-flow">
            <div class="mig-stage-card">
              <div class="small tertiary">源站（迁出）</div>
              <b>{{ preflight.source.serverName }}</b>
              <div class="small secondary">{{ adapterText(preflight.source.adapter) }} · <span class="mono">{{ preflight.source.host }}</span></div>
              <div class="mig-facts small">
                <span class="tag">{{ preflight.source.siteType || '站点' }}<template v-if="preflight.source.runtime"> · {{ preflight.source.runtime }}</template></span>
                <span class="tag">{{ preflight.source.domains.length }} 个域名</span>
                <span class="tag" :class="preflight.source.httpsEnabled ? 'on' : ''">{{ preflight.source.httpsEnabled ? '已开 HTTPS' : '未开 HTTPS' }}</span>
                <span class="tag warn" v-if="preflight.source.hasDatabase">含数据库 {{ preflight.source.databases.join('/') }}</span>
              </div>
            </div>

            <div class="mig-arrow"><ui-icon name="chevron"></ui-icon></div>

            <div class="mig-stage-card">
              <div class="small tertiary">目标 1Panel（迁入）</div>
              <b>{{ preflight.target.serverName }}</b>
              <div class="small secondary">1Panel · <span class="mono">{{ preflight.target.host }}</span></div>
              <div class="mig-facts small">
                <span class="tag" :class="preflight.target.openRestyReady ? 'on' : 'warn'">{{ preflight.target.openRestyReady ? 'OpenResty 运行中' : 'OpenResty 待检查' }}</span>
                <span class="tag">{{ preflight.target.plannedType === 'proxy' ? '反向代理 ' + (preflight.target.plannedProxy || '') : '静态站点' }}</span>
                <span class="tag on" v-if="preflight.target.matchingCert">已有匹配证书</span>
                <span class="tag">防环模式 {{ preflight.target.plannedHttpMode }}</span>
              </div>
            </div>

            <div class="mig-arrow"><ui-icon name="chevron"></ui-icon></div>

            <div class="mig-stage-card">
              <div class="small tertiary">边缘 / DNS 切流与回滚</div>
              <b>{{ preflight.cutover.detected ? preflight.cutover.providerLabel : '手动切换 DNS' }}</b>
              <div class="small secondary mono" v-if="preflight.cutover.detected">{{ preflight.cutover.currentOrigin || '当前记录' }} → {{ preflight.cutover.targetOrigin }}</div>
              <div class="small secondary" v-else>未连接对应 DNS 云账号</div>
              <div class="mig-facts small" v-if="preflight.cutover.detected">
                <span class="tag on">{{ preflight.cutover.capability }}</span>
                <span class="tag" v-if="preflight.cutover.sslMode">SSL: {{ preflight.cutover.sslMode }}</span>
                <span class="tag" v-if="preflight.cutover.proxied">保持边缘代理</span>
              </div>
            </div>
          </div>

          <div class="group-title">预检结论（{{ preflight.ready ? '满足自动编排条件' : '存在阻塞项需先处理' }}）</div>
          <div class="group">
            <div class="row" v-for="c in preflight.checks" :key="c.code" style="align-items: flex-start">
              <span class="tag" :class="badgeOf(c.level)[0]">{{ badgeOf(c.level)[1] }}</span>
              <div class="grow">
                <div><b>{{ c.title }}</b></div>
                <div class="small secondary">{{ c.detail }}</div>
              </div>
              <button class="plain small" v-if="c.code === 'TARGET_1PANEL_NO_API'" @click="$emit('close'); $emit('server', form.targetServerId)">去配置 1Panel</button>
              <button class="plain small" v-else-if="c.code === 'SOURCE_BT_UNCONFIGURED'" @click="$emit('close'); $emit('server', form.sourceServerId)">去配置宝塔</button>
            </div>
          </div>

          <template v-if="preflight.manualSteps.length || preflight.smokeCommands.length">
            <div class="group-title">切流前数据同步与本地冒烟验证建议</div>
            <div class="group">
              <div class="row small secondary" v-for="(m, idx) in preflight.manualSteps" :key="'m' + idx">
                <ui-icon name="info" style="color: var(--accent)"></ui-icon>
                <span class="grow">{{ m }}</span>
              </div>
              <div class="row" v-for="(cmd, idx) in preflight.smokeCommands" :key="'cmd' + idx">
                <code class="mono small grow" style="overflow-x: auto">{{ cmd }}</code>
                <button class="plain small" @click="copyCmd(cmd)"><ui-icon name="copy"></ui-icon>复制验证命令</button>
              </div>
            </div>
          </template>

          <template v-if="!plan && preflight.proposedSteps.length">
            <div class="group-title">分阶段执行预览（共 {{ preflight.proposedSteps.length }} 步）</div>
            <div class="group">
              <div class="row" v-for="(st, i) in preflight.proposedSteps" :key="i">
                <span class="step-idx num">{{ i + 1 }}</span>
                <div class="grow">
                  <div><span class="tag" style="margin-right: 6px">{{ st.stageLabel }}</span>{{ st.summary }}</div>
                  <div class="small tertiary"><code class="mono">{{ st.capability }}</code> · {{ st.via }} · {{ st.reversible ? '支持一键撤销' : '不可撤销' }}</div>
                </div>
              </div>
            </div>
          </template>
        </template>

        <!-- Generated Executable Checklist Plan -->
        <div v-if="plan" style="margin-top: 16px">
          <plan-card :plan="plan" :server-name="targetServerName" @done="$emit('done', plan)"></plan-card>
        </div>
      </template>

      <div class="sheet-actions" style="margin-top: 14px">
        <button @click="$emit('close')">关闭</button>
      </div>
    </div>
  </div>`,
};
