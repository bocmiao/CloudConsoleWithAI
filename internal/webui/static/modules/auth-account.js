/* Web edition installation wizard, login/2FA screen, and account security settings. */
import { api, notify, pref, setPref } from './api-client.js';
const { ref, reactive, computed, watch, onMounted, nextTick } = Vue;

// ---- Web edition: logging in, and the account ----

// uaText names a browser from its UA string: 「Chrome · Windows」.
function uaText(ua) {
  const s = String(ua || '');
  const b = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : '浏览器';
  const o = /Windows/.test(s) ? 'Windows' : /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return o ? `${b} · ${o}` : b;
}

// LoginApp is the whole page until someone logs in to the web edition
// (or, the first time, makes the account with the setup code).
const LOGIN_WAYS = [{ id: 'password', text: '密码' }, { id: 'email', text: '邮箱验证码' }, { id: 'sms', text: '短信验证码' }];
// The web edition's install wizard, before a database is chosen: the
// setup code, where the data goes, then the first account.
export const InstallApp = {
  props: { state: Object },
  setup(props) {
    const step = ref(1);
    const f = reactive({ code: '', kind: 'sqlite', host: '127.0.0.1', port: 3306, database: 'miaopanel', user: 'miaopanel', password: '',
      name: 'admin', pw: '', pw2: '' });
    const busy = ref(false), error = ref(''), checked = ref(''), existing = ref(''), where = ref('');
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const insecure = !props.state.https && !local && location.protocol !== 'https:';
    const body = () => ({ code: f.code, kind: f.kind, mysql: { host: f.host.trim(), port: Number(f.port) || 3306, database: f.database.trim(), user: f.user.trim(), password: f.password } });
    watch(() => [f.kind, f.host, f.port, f.database, f.user, f.password], () => { checked.value = ''; });
    async function run(fn) {
      error.value = ''; busy.value = true;
      try { await fn(); } catch (e) { error.value = e.message; } finally { busy.value = false; }
    }
    const sqlite = ref('');
    const checkCode = () => run(async () => { sqlite.value = (await api('POST', '/api/install/code', { code: f.code })).sqlite; step.value = 2; });
    const testDB = () => run(async () => { const r = await api('POST', '/api/install/check', body());
      checked.value = r.version + (r.missing ? `；库 ${f.database.trim()} 还不存在，下一步会自动创建` : ''); });
    const saveDB = () => run(async () => {
      const r = await api('POST', '/api/install/database', body());
      where.value = r.where;
      if (r.users > 0) existing.value = r.where; else step.value = 3;
    });
    const createAdmin = () => run(async () => {
      if (f.pw !== f.pw2) throw new Error('两次输入的密码不一样');
      await api('POST', '/api/auth/setup', { code: f.code, name: f.name, password: f.pw });
      location.reload();
    });
    const submit = () => (step.value === 1 ? checkCode() : step.value === 2 ? saveDB() : createAdmin());
    const STEPS = ['初始化码', '数据库', '管理员账号'];
    return { step, f, busy, error, checked, existing, where, sqlite, insecure, STEPS, submit, testDB, reload: () => location.reload() };
  },
  template: `
  <div class="login-page">
    <form class="login-card install-card" @submit.prevent="submit">
      <div class="login-brand"><span class="app-mark"><miao-logo></miao-logo></span>
        <div><div class="login-name">Miao Panel</div><div class="small tertiary">安装向导</div></div></div>
      <ol class="install-steps" aria-label="安装步骤">
        <li v-for="(t, i) in STEPS" :key="t" :class="{ on: step === i + 1, done: step > i + 1 }"><span class="n">{{ i + 1 }}</span>{{ t }}</li>
      </ol>
      <div class="login-warn" v-if="insecure" role="alert"><ui-icon name="warn"></ui-icon><span>现在是 HTTP 连接，填写的内容会明文传输。安装好后建议配置 HTTPS（部署说明里有设置方法）。</span></div>

      <template v-if="step === 1">
        <h1>输入初始化码</h1>
        <p class="small secondary">初始化码在启动 Miao Panel 的终端里（用安装脚本的话，脚本最后会显示），也保存在数据目录的 <code>setup-code</code> 文件里。只有能登录这台服务器的人才看得到，别人抢不走安装。</p>
        <label class="field"><span>初始化码</span><input v-model="f.code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX" required autofocus></label>
      </template>

      <template v-else-if="step === 2 && existing">
        <h1>已连接到原有数据</h1>
        <p class="small secondary">{{ existing }} 里已经有 Miao Panel 的账号和数据，直接用原来的账号登录就行。</p>
      </template>
      <template v-else-if="step === 2">
        <h1>数据保存在哪里</h1>
        <div class="segmented install-kind" role="radiogroup" aria-label="数据库">
          <button type="button" role="radio" :aria-checked="f.kind === 'sqlite'" :class="{ on: f.kind === 'sqlite' }" @click="f.kind = 'sqlite'">内置数据库（推荐）</button>
          <button type="button" role="radio" :aria-checked="f.kind === 'mysql'" :class="{ on: f.kind === 'mysql' }" @click="f.kind = 'mysql'">MySQL</button>
        </div>
        <p class="small secondary" v-if="f.kind === 'sqlite'">不用另外建库：数据保存在 <code>{{ sqlite }}</code>，自动创建。备份时复制整个数据目录即可。</p>
        <template v-else>
          <p class="small secondary">需要 MySQL 5.7+ 或 MariaDB 10.3+。填一个能使用这个库的账号（可以在 1Panel、宝塔的「数据库」页面一起建好，字符集选 utf8mb4）；库还不存在、账号又有建库权限时会自动创建。服务器的密码和密钥仍然只保存在数据目录里，不会写进 MySQL。</p>
          <div class="install-row">
            <label class="field grow"><span>地址</span><input v-model="f.host" autocomplete="off" spellcheck="false" required placeholder="127.0.0.1"></label>
            <label class="field install-port"><span>端口</span><input v-model.number="f.port" type="number" min="1" max="65535" required></label>
          </div>
          <label class="field"><span>数据库名</span><input v-model="f.database" autocomplete="off" spellcheck="false" required></label>
          <label class="field"><span>用户名</span><input v-model="f.user" autocomplete="off" spellcheck="false" required></label>
          <label class="field"><span>密码</span><input v-model="f.password" type="password" autocomplete="new-password"></label>
          <div class="install-check"><button type="button" @click="testDB" :disabled="busy">测试连接</button>
            <span class="small" v-if="checked"><span class="sdot good"></span>连接成功：{{ checked }}</span></div>
        </template>
      </template>

      <template v-else>
        <h1>创建管理员账号</h1>
        <p class="small secondary">数据库已就绪：{{ where }}</p>
        <label class="field"><span>用户名</span><input v-model="f.name" autocomplete="username" autocapitalize="off" spellcheck="false" required></label>
        <label class="field"><span>密码</span><input type="password" v-model="f.pw" autocomplete="new-password" required autofocus></label>
        <label class="field"><span>再输一次密码</span><input type="password" v-model="f.pw2" autocomplete="new-password" required></label>
        <p class="small tertiary">至少 8 个字符。这个账号能管理你所有的服务器，请用一个别处没用过的密码，登录后建议开启两步验证。</p>
      </template>

      <div class="login-error" v-if="error" role="alert"><ui-icon name="alert"></ui-icon><span>{{ error }}</span></div>
      <button class="primary login-btn" type="button" v-if="existing" @click="reload">去登录</button>
      <button class="primary login-btn" type="submit" v-else :disabled="busy">{{ busy ? '请稍候……' : step === 1 ? '下一步' : step === 2 ? (f.kind === 'mysql' ? '连接并创建数据表' : '下一步') : '完成安装并登录' }}</button>
    </form>
    <p class="small tertiary login-foot">Miao Panel {{ state.version }} · 开源项目（GPL-3.0）</p>
  </div>`,
};

export const LoginApp = {
  props: { state: Object },
  setup(props) {
    const setup = ref(!!props.state.setup);
    const methods = props.state.methods || { password: true };
    // The ways turned on, the one used last time first.
    const ways = LOGIN_WAYS.filter(w => methods[w.id]);
    const last = pref('miao.loginWay', '');
    const way = ref(ways.some(w => w.id === last) ? last : (ways[0] || LOGIN_WAYS[0]).id);
    const f = reactive({ code: '', name: setup.value ? 'admin' : '', password: '', password2: '', totp: '', target: '', loginCode: '' });
    const needCode = ref(false), busy = ref(false), error = ref(''), note = ref('');
    const codeEl = ref(null), loginCodeEl = ref(null);
    const wait = ref(0), sending = ref(false);
    let timer = null;
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const insecure = !props.state.https && !local && location.protocol !== 'https:';
    watch(way, v => { setPref('miao.loginWay', v); needCode.value = false; error.value = ''; note.value = ''; f.totp = ''; });
    function countdown() {
      clearInterval(timer);
      wait.value = 60;
      timer = setInterval(() => { if (--wait.value <= 0) clearInterval(timer); }, 1000);
    }
    async function sendCode() {
      error.value = ''; note.value = '';
      if (!f.target.trim()) { error.value = way.value === 'email' ? '请填写邮箱' : '请填写手机号'; return; }
      sending.value = true;
      try {
        const r = await api('POST', '/api/auth/code', { channel: way.value, target: f.target });
        note.value = r.done;
        countdown();
        nextTick(() => loginCodeEl.value && loginCodeEl.value.focus());
      } catch (e) {
        error.value = e.message;
        const m = e.message.match(/(\d+) 秒后/);
        if (e.code === 'too_soon' && m) { countdown(); wait.value = Number(m[1]); }
      } finally { sending.value = false; }
    }
    async function submit() {
      error.value = '';
      if (setup.value && f.password !== f.password2) { error.value = '两次输入的密码不一样'; return; }
      busy.value = true;
      try {
        if (setup.value) await api('POST', '/api/auth/setup', { code: f.code, name: f.name, password: f.password });
        else if (way.value === 'password') await api('POST', '/api/auth/login', { name: f.name, password: f.password, code: f.totp });
        else await api('POST', '/api/auth/login', { channel: way.value, target: f.target, loginCode: f.loginCode, code: f.totp });
        location.reload();
        return;
      } catch (e) {
        if (e.code === 'need_code') {
          needCode.value = true;
          nextTick(() => codeEl.value && codeEl.value.focus());
        } else {
          error.value = e.message;
          if (e.code === 'setup_done') setup.value = false;
          if (e.code === 'bad_code') f.totp = '';
          if (e.code === 'method_off') location.reload();
        }
      }
      busy.value = false;
    }
    return { setup, ways, way, f, needCode, busy, error, note, codeEl, loginCodeEl, wait, sending, insecure, sendCode, submit };
  },
  template: `
  <div class="login-page">
    <form class="login-card" @submit.prevent="submit">
      <div class="login-brand"><span class="app-mark"><miao-logo></miao-logo></span>
        <div><div class="login-name">Miao Panel</div><div class="small tertiary">Web 版</div></div></div>
      <h1>{{ setup ? '创建管理员账号' : '登录' }}</h1>
      <p class="small secondary" v-if="setup">第一次使用，需要服务器上的初始化码：在启动 Miao Panel 的终端里（Docker 用 <code>docker logs miaopanel</code>，服务用 <code>journalctl -u miaopanel</code>），也保存在数据目录的 <code>setup-code</code> 文件里。</p>
      <div class="login-warn" v-if="insecure" role="alert"><ui-icon name="warn"></ui-icon><span>现在是 HTTP 连接，密码会明文传输。请改用 HTTPS 访问（部署说明里有设置方法）。</span></div>
      <div class="segmented login-ways" v-if="!setup && ways.length > 1" role="tablist" aria-label="登录方式">
        <button type="button" v-for="w in ways" :key="w.id" role="tab" :aria-selected="way === w.id" :class="{ on: way === w.id }" @click="way = w.id">{{ w.text }}</button>
      </div>
      <label class="field" v-if="setup"><span>初始化码</span><input v-model="f.code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX" required></label>
      <template v-if="setup || way === 'password'">
        <label class="field"><span>{{ setup ? '用户名' : '账号' }}</span><input v-model="f.name" autocomplete="username" autocapitalize="off" spellcheck="false" required :autofocus="!setup"
          :placeholder="setup ? '' : '用户名，或者绑定的邮箱、手机号'"></label>
        <label class="field"><span>密码</span><input type="password" v-model="f.password" :autocomplete="setup ? 'new-password' : 'current-password'" required></label>
        <label class="field" v-if="setup"><span>再输一次密码</span><input type="password" v-model="f.password2" autocomplete="new-password" required></label>
        <p class="small tertiary" v-if="setup">至少 8 个字符。这个账号能管理你所有的服务器，请用一个别处没用过的密码，登录后建议开启两步验证。</p>
      </template>
      <template v-else>
        <label class="field"><span>{{ way === 'email' ? '邮箱' : '手机号' }}</span>
          <span class="login-send"><input v-model="f.target" :type="way === 'email' ? 'email' : 'tel'" :autocomplete="way === 'email' ? 'email' : 'tel'" autocapitalize="off" spellcheck="false" required
            :placeholder="way === 'email' ? '绑定的邮箱' : '绑定的手机号'" :aria-label="way === 'email' ? '邮箱' : '手机号'">
            <button type="button" @click="sendCode" :disabled="sending || wait > 0">{{ wait > 0 ? wait + ' 秒后重发' : sending ? '正在发送……' : '获取验证码' }}</button></span></label>
        <label class="field"><span>{{ way === 'email' ? '邮件' : '短信' }}里的验证码</span><input ref="loginCodeEl" v-model="f.loginCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 位数字" required></label>
        <p class="small secondary" v-if="note" role="status">{{ note }}</p>
      </template>
      <label class="field" v-if="needCode"><span>两步验证码</span><input ref="codeEl" v-model="f.totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="身份验证器 App 里的 6 位数字"></label>
      <div class="login-error" v-if="error" role="alert"><ui-icon name="alert"></ui-icon><span>{{ error }}</span></div>
      <button class="primary login-btn" type="submit" :disabled="busy">{{ busy ? '请稍候……' : setup ? '创建并登录' : '登录' }}</button>
    </form>
    <p class="small tertiary login-foot">Miao Panel {{ state.version }} · 开源项目（GPL-3.0）</p>
  </div>`,
};

// AccountPanel is 设置 → 账号与安全 in the web edition.
export const AccountPanel = {
  setup() {
    const acct = ref(null);
    const pw = reactive({ open: false, old: '', new1: '', new2: '', busy: false, error: '' });
    const tf = reactive({ setup: null, code: '', password: '', off: false, busy: false, error: '' });
    async function load() {
      try { acct.value = await api('GET', '/api/account'); } catch (e) { notify(e.message, 'error'); }
    }
    onMounted(load);
    async function savePassword() {
      pw.error = '';
      if (pw.new1 !== pw.new2) { pw.error = '两次输入的新密码不一样'; return; }
      pw.busy = true;
      try {
        await api('PUT', '/api/account/password', { old: pw.old, new: pw.new1 });
        Object.assign(pw, { open: false, old: '', new1: '', new2: '' });
        notify('密码已修改，其他地方的登录都已退出');
        load();
      } catch (e) { pw.error = e.message; } finally { pw.busy = false; }
    }
    async function beginTOTP() {
      tf.error = ''; tf.busy = true;
      try { tf.setup = await api('POST', '/api/account/totp', { password: tf.password }); tf.code = ''; } catch (e) { tf.error = e.message; } finally { tf.busy = false; }
    }
    async function enableTOTP() {
      tf.error = ''; tf.busy = true;
      try {
        await api('PUT', '/api/account/totp', { code: tf.code, password: tf.password });
        Object.assign(tf, { setup: null, off: false, password: '', code: '' });
        notify('两步验证已开启，以后登录要输入 App 里的验证码');
        load();
      } catch (e) { tf.error = e.message; } finally { tf.busy = false; }
    }
    async function disableTOTP() {
      tf.error = ''; tf.busy = true;
      try {
        await api('POST', '/api/account/totp/off', { password: tf.password });
        Object.assign(tf, { off: false, password: '' });
        notify('两步验证已关闭');
        load();
      } catch (e) { tf.error = e.message; } finally { tf.busy = false; }
    }
    function cancelTOTP() { Object.assign(tf, { setup: null, off: false, password: '', code: '', error: '' }); }
    async function endSession(s) {
      try { await api('DELETE', `/api/account/sessions/${s.key}`); notify('已让这个设备退出登录'); load(); } catch (e) { notify(e.message, 'error'); }
    }
    async function logout() {
      try { await api('POST', '/api/auth/logout'); } catch { /* logged out anyway */ }
      location.reload();
    }
    const when = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '';

    // ---- Ways of logging in ----
    const methodBusy = ref(false);
    async function setMethod(k, on) {
      if (acct.value.methods[k] === on) return;
      const m = { ...acct.value.methods, [k]: on };
      if (k === 'password' && !on && !confirm('关闭密码登录后，只能用验证码登录。\n收不到验证码时（比如邮箱或短信设置出了问题），可以在服务器上运行 miaopanel reset-password 重新开启密码登录。确定关闭吗？')) return;
      methodBusy.value = true;
      try {
        Object.assign(acct.value, await api('PUT', '/api/account/methods', m));
        notify(on ? '已开启' : '已关闭');
      } catch (e) { notify(e.message, 'error'); } finally { methodBusy.value = false; }
    }
    const methodNote = k => {
      const a = acct.value, name = { email: '邮箱', sms: '手机号' }[k], sender = { email: a.mail.configured, sms: a.sms.configured }[k];
      const bound = { email: a.email, sms: a.phone }[k];
      if (a.methods[k] && !a.active[k]) return `已开启，但${k === 'email' ? '发信邮箱' : '短信'}设置不完整，暂时不能用`;
      if (a.methods[k]) return `已开启：用绑定的${name}收验证码登录`;
      if (!sender && !bound) return `先在下面设置${k === 'email' ? '发信邮箱' : '短信'}，再绑定${name}`;
      if (!sender) return `先在下面设置${k === 'email' ? '发信邮箱' : '短信'}`;
      if (!bound) return `先在下面绑定${name}`;
      return '未开启';
    };
    const canOn = k => { const a = acct.value; return k === 'email' ? a.mail.configured && !!a.email : a.sms.configured && !!a.phone; };

    // Codes only to the administrator's email and phone: on at once, off
    // with the password.
    const scope = reactive({ asking: false, password: '', busy: false, error: '' });
    function scopeOff() { if (acct.value.adminOnly) Object.assign(scope, { asking: true, password: '', error: '' }); }
    async function setScope(on) {
      if (on && acct.value.adminOnly) return;
      scope.busy = true; scope.error = '';
      try {
        const r = await api('PUT', '/api/account/send-scope', { on, password: on ? '' : scope.password });
        acct.value.adminOnly = r.adminOnly;
        Object.assign(scope, { asking: false, password: '' });
        notify(on ? '已开启：验证码只发给管理员邮箱和手机号' : '已关闭发送限制');
      } catch (e) { scope.error = e.message; if (on) notify(e.message, 'error'); } finally { scope.busy = false; }
    }

    // Binding: the password, then a code sent to the new address.
    const bd = reactive({ open: false, channel: 'email', mode: 'bind', step: 1, target: '', password: '', code: '', busy: false, error: '' });
    function openBind(channel, mode) { Object.assign(bd, { open: true, channel, mode, step: 1, target: '', password: '', code: '', busy: false, error: '' }); }
    async function bindSend() {
      bd.busy = true; bd.error = '';
      try {
        await api('POST', '/api/account/bind', { channel: bd.channel, target: bd.target, password: bd.password });
        bd.step = 2; bd.password = '';
      } catch (e) { bd.error = e.message; } finally { bd.busy = false; }
    }
    async function bindConfirm() {
      bd.busy = true; bd.error = '';
      try {
        const r = await api('PUT', '/api/account/bind', { channel: bd.channel, code: bd.code });
        bd.open = false;
        notify('已绑定 ' + r.target);
        load();
      } catch (e) { bd.error = e.message; } finally { bd.busy = false; }
    }
    async function unbind() {
      bd.busy = true; bd.error = '';
      try {
        await api('POST', '/api/account/unbind', { channel: bd.channel, password: bd.password });
        bd.open = false;
        notify('已解绑');
        load();
      } catch (e) { bd.error = e.message; } finally { bd.busy = false; }
    }

    // Where codes are sent from.
    const ml = reactive({ open: false, preset: '', host: '', port: 465, security: 'ssl', username: '', smtpPassword: '', from: '', fromName: 'Miao Panel', to: '', current: '', busy: '', error: '', ok: '' });
    function openMail() {
      const m = acct.value.mail;
      Object.assign(ml, { open: true, preset: '', host: m.host || '', port: m.port || 465, security: m.security || 'ssl', username: m.username || '', smtpPassword: '',
        from: m.from || '', fromName: m.fromName || 'Miao Panel', to: acct.value.email || m.username || '', current: '', busy: '', error: '', ok: '' });
      const p = acct.value.presets.find(x => x.host === ml.host);
      ml.preset = p ? p.id : '';
    }
    const mailPreset = computed(() => acct.value ? acct.value.presets.find(x => x.id === ml.preset) : null);
    watch(() => ml.preset, id => {
      const p = acct.value && acct.value.presets.find(x => x.id === id);
      if (p) Object.assign(ml, { host: p.host, port: p.port, security: p.security });
    });
    const mailBody = () => ({ host: ml.host, port: Number(ml.port), security: ml.security, username: ml.username.trim(), smtpPassword: ml.smtpPassword,
      from: ml.from.trim(), fromName: ml.fromName.trim() });
    async function mailRun(kind) {
      ml.busy = kind; ml.error = ''; ml.ok = '';
      try {
        if (kind === 'test') {
          await api('POST', '/api/account/mail/test', { ...mailBody(), to: ml.to });
          ml.ok = '测试邮件已发出，去 ' + ml.to + ' 看看（可能在垃圾邮件里）';
        } else if (kind === 'save') {
          acct.value.mail = await api('PUT', '/api/account/mail', { ...mailBody(), current: ml.current });
          ml.open = false; notify('发信设置已保存'); load();
        } else {
          if (!confirm('清除发信设置？邮箱验证码登录会停用。')) { ml.busy = ''; return; }
          await api('POST', '/api/account/mail/clear', { current: ml.current });
          ml.open = false; notify('已清除'); load();
        }
      } catch (e) { ml.error = e.message; } finally { ml.busy = ''; }
    }
    const sm = reactive({ open: false, provider: 'tencent', appId: '', sign: '', template: '', params: 2, region: 'ap-guangzhou', accessKeyId: '', accessKeySecret: '',
      codeVar: 'code', minutesVar: '', dailyLimit: 30, phone: '', current: '', busy: '', error: '', ok: '' });
    // Each provider keeps what was typed for it while switching back and forth.
    function openSMS() {
      const v = acct.value.sms;
      Object.assign(sm, { open: true, provider: v.provider || 'tencent', appId: v.appId || '', sign: v.sign || '', template: v.template || '', params: v.params || 2,
        region: v.region || 'ap-guangzhou', accessKeyId: v.accessKeyId || '', accessKeySecret: '', codeVar: v.codeVar || 'code', minutesVar: v.minutesVar || '',
        dailyLimit: v.dailyLimit || 30, phone: acct.value.phone || '', current: '', busy: '', error: '', ok: '' });
    }
    // Template IDs differ between the two: switching shows the saved one
    // for that provider, or none.
    watch(() => sm.provider, (p, old) => {
      if (!sm.open || !old || p === old) return;
      const v = acct.value.sms;
      Object.assign(sm, { template: v.provider === p ? v.template || '' : '', error: '', ok: '' });
    });
    const smsBody = () => sm.provider === 'aliyun'
      ? { provider: 'aliyun', sign: sm.sign.trim(), template: sm.template.trim(), accessKeyId: sm.accessKeyId.trim(), accessKeySecret: sm.accessKeySecret,
        codeVar: sm.codeVar.trim(), minutesVar: sm.minutesVar.trim(), dailyLimit: Number(sm.dailyLimit) }
      : { provider: 'tencent', appId: sm.appId.trim(), sign: sm.sign.trim(), template: sm.template.trim(), params: Number(sm.params), region: sm.region, dailyLimit: Number(sm.dailyLimit) };
    const smsFilled = computed(() => sm.sign.trim() && sm.template.trim() && (sm.provider === 'aliyun'
      ? sm.accessKeyId.trim() && (sm.accessKeySecret || (acct.value && acct.value.sms.hasSecret && acct.value.sms.provider === 'aliyun'))
      : sm.appId.trim() && acct.value && acct.value.sms.keys));
    async function smsRun(kind) {
      sm.busy = kind; sm.error = ''; sm.ok = '';
      try {
        if (kind === 'test') {
          await api('POST', '/api/account/sms/test', { ...smsBody(), phone: sm.phone });
          sm.ok = '测试短信已发出（验证码 123456），看看手机收到没有';
        } else if (kind === 'save') {
          await api('PUT', '/api/account/sms', { ...smsBody(), current: sm.current });
          sm.open = false; notify('短信设置已保存'); load();
        } else {
          if (!confirm('清除短信设置？短信验证码登录会停用。')) { sm.busy = ''; return; }
          await api('POST', '/api/account/sms/clear', { current: sm.current });
          sm.open = false; notify('已清除'); load();
        }
      } catch (e) { sm.error = e.message; } finally { sm.busy = ''; }
    }
    const mailText = computed(() => {
      const m = acct.value && acct.value.mail;
      return m && m.configured ? `${m.from || m.username}（${m.host}:${m.port}）` : '还没有设置';
    });
    const smsText = computed(() => {
      const v = acct.value && acct.value.sms;
      if (!v || !v.configured) return '还没有设置';
      return `${v.provider === 'aliyun' ? '阿里云' : '腾讯云'}短信，签名【${v.sign}】，模板 ${v.template}，今天已发 ${v.sentToday} / ${v.dailyLimit} 条`;
    });
    const SMS_REGIONS = [['ap-guangzhou', '广州'], ['ap-beijing', '北京'], ['ap-nanjing', '南京']];

    return { acct, pw, tf, savePassword, beginTOTP, enableTOTP, disableTOTP, cancelTOTP, endSession, logout, when, uaText,
      methodBusy, setMethod, methodNote, canOn, bd, openBind, bindSend, bindConfirm, unbind, scope, scopeOff, setScope,
      ml, openMail, mailPreset, mailRun, sm, openSMS, smsRun, smsFilled, mailText, smsText, SMS_REGIONS };
  },
  template: `
  <div class="group" v-if="acct">
    <div class="row"><span class="k">用户名</span><span class="v">{{ acct.name }}</span></div>
    <div class="row"><span class="k">密码</span><span class="grow small tertiary">上次修改：{{ when(acct.changedAt) }}</span>
      <button class="small" @click="pw.open = !pw.open">{{ pw.open ? '取消' : '修改密码' }}</button></div>
    <template v-if="pw.open">
      <div class="row form"><span class="k">原密码</span><span class="v"><input type="password" v-model="pw.old" autocomplete="current-password" aria-label="原密码"></span></div>
      <div class="row form"><span class="k">新密码</span><span class="v"><input type="password" v-model="pw.new1" autocomplete="new-password" placeholder="至少 8 个字符" aria-label="新密码"></span></div>
      <div class="row form"><span class="k">再输一次</span><span class="v"><input type="password" v-model="pw.new2" autocomplete="new-password" aria-label="再输一次新密码"></span></div>
      <div class="row"><span class="grow small st-crit">{{ pw.error }}</span><button class="primary small" @click="savePassword" :disabled="pw.busy || !pw.old || !pw.new1">保存新密码</button></div>
    </template>
    <div class="row"><span class="k">两步验证</span>
      <span class="grow small" :class="acct.totp ? 'st-ok' : 'st-warn'">{{ acct.totp ? '已开启：登录时还要输入手机 App 里的验证码' : '未开启。建议开启：就算密码泄露，别人也登录不了' }}</span>
      <button class="small" v-if="!acct.totp && !tf.setup && !tf.off" @click="tf.off = true; tf.error = ''">开启两步验证</button>
      <button class="small" v-if="acct.totp && !tf.off" @click="tf.off = true">关闭</button></div>
    <div class="row form" v-if="!acct.totp && tf.off && !tf.setup"><span class="k">输入密码开启</span>
      <span class="v"><input type="password" v-model="tf.password" autocomplete="current-password" aria-label="密码" @keydown.enter="beginTOTP"></span>
      <button class="primary small" @click="beginTOTP" :disabled="tf.busy || !tf.password">继续</button>
      <button class="plain small" @click="tf.off = false; tf.password = ''; tf.error = ''">取消</button></div>
    <div class="row small st-crit" v-if="!acct.totp && tf.off && !tf.setup && tf.error">{{ tf.error }}</div>
    <div class="row totp-setup" v-if="tf.setup">
      <img :src="tf.setup.qr" alt="两步验证二维码" width="168" height="168">
      <div class="grow">
        <p class="small">1. 用身份验证器 App（如 Google Authenticator、Microsoft Authenticator、腾讯身份验证器）扫描二维码；扫不了就手动输入密钥：</p>
        <p class="mono totp-secret">{{ tf.setup.secret }}</p>
        <p class="small">2. 输入 App 显示的 6 位验证码：</p>
        <div class="totp-confirm"><input v-model="tf.code" inputmode="numeric" maxlength="6" placeholder="123456" aria-label="验证码" @keydown.enter="enableTOTP">
          <button class="primary small" @click="enableTOTP" :disabled="tf.busy || tf.code.length !== 6">确认开启</button>
          <button class="plain small" @click="cancelTOTP">取消</button></div>
        <p class="small st-crit" v-if="tf.error">{{ tf.error }}</p>
      </div>
    </div>
    <div class="row" v-if="acct.totp && tf.off"><span class="k">输入密码关闭</span>
      <span class="v"><input type="password" v-model="tf.password" autocomplete="current-password" aria-label="密码" @keydown.enter="disableTOTP"></span>
      <button class="small destructive" @click="disableTOTP" :disabled="tf.busy || !tf.password">关闭两步验证</button>
      <button class="plain small" @click="tf.off = false; tf.error = ''">取消</button></div>
    <div class="row small st-crit" v-if="acct.totp && tf.off && tf.error">{{ tf.error }}</div>
  </div>
  <template v-if="acct">
  <div class="group-title">登录方式</div>
  <div class="group login-methods">
    <div class="row"><div class="grow"><div>密码</div><div class="small tertiary">{{ acct.methods.password ? '账号（用户名或绑定的邮箱、手机号）加密码' : '已关闭：只能用验证码登录' }}</div></div>
      <span class="segmented" role="radiogroup" aria-label="密码登录"><button role="radio" :aria-checked="!acct.methods.password" :class="{ on: !acct.methods.password }" @click="setMethod('password', false)" :disabled="methodBusy">关闭</button>
        <button role="radio" :aria-checked="acct.methods.password" :class="{ on: acct.methods.password }" @click="setMethod('password', true)" :disabled="methodBusy">开启</button></span></div>
    <div class="row" v-for="k in ['email', 'sms']" :key="k"><div class="grow"><div>{{ k === 'email' ? '邮箱验证码' : '短信验证码' }}</div>
        <div class="small" :class="acct.methods[k] && !acct.active[k] ? 'st-warn' : 'tertiary'">{{ methodNote(k) }}</div></div>
      <span class="segmented" role="radiogroup" :aria-label="k === 'email' ? '邮箱验证码登录' : '短信验证码登录'"><button role="radio" :aria-checked="!acct.methods[k]" :class="{ on: !acct.methods[k] }" @click="setMethod(k, false)" :disabled="methodBusy">关闭</button>
        <button role="radio" :aria-checked="acct.methods[k]" :class="{ on: acct.methods[k] }" @click="setMethod(k, true)" :disabled="methodBusy || (!acct.methods[k] && !canOn(k))">开启</button></span></div>
    <div class="row small tertiary">验证码 10 分钟内有效、只能用一次；开了两步验证的账号，用验证码登录后还要输入 App 里的验证码。</div>
  </div>
  <div class="group-title">管理员邮箱和手机号</div>
  <div class="group">
    <div class="row"><div class="grow"><div>只给管理员邮箱和手机号发送</div>
        <div class="small tertiary">{{ acct.adminOnly ? '已开启：登录验证码和测试邮件、短信只发到下面这两个，其他的一律拒发（记在操作记录里）；要更换邮箱或手机号，先关闭它' : '已关闭：可以更换绑定，测试邮件、短信可以发到别的地址。登录验证码仍然只发给绑定的邮箱和手机号' }}</div></div>
      <span class="segmented" role="radiogroup" aria-label="只给管理员邮箱和手机号发送"><button role="radio" :aria-checked="!acct.adminOnly" :class="{ on: !acct.adminOnly }" @click="scopeOff" :disabled="scope.busy">关闭</button>
        <button role="radio" :aria-checked="acct.adminOnly" :class="{ on: acct.adminOnly }" @click="setScope(true)" :disabled="scope.busy">开启</button></span></div>
    <div class="row" v-if="scope.asking"><span class="k">输入密码关闭</span>
      <span class="v"><input type="password" v-model="scope.password" autocomplete="current-password" aria-label="关闭发送限制的账号密码" @keydown.enter="setScope(false)"></span>
      <button class="small destructive" @click="setScope(false)" :disabled="scope.busy || !scope.password">关闭限制</button>
      <button class="plain small" @click="scope.asking = false; scope.error = ''">取消</button></div>
    <div class="row small st-crit" v-if="scope.asking && scope.error">{{ scope.error }}</div>
    <div class="row"><span class="k">邮箱</span><span class="grow" :class="{ tertiary: !acct.email }">{{ acct.email || '未绑定' }}</span>
      <button class="small" @click="openBind('email', 'bind')" :disabled="!acct.mail.configured || (acct.adminOnly && !!acct.email)"
        :title="!acct.mail.configured ? '先设置发信邮箱' : acct.adminOnly && acct.email ? '先关闭「只给管理员邮箱和手机号发送」' : ''">{{ acct.email ? '更换' : '绑定' }}</button>
      <button class="small plain" v-if="acct.email" @click="openBind('email', 'unbind')">解绑</button></div>
    <div class="row"><span class="k">手机号</span><span class="grow" :class="{ tertiary: !acct.phone }">{{ acct.phone || '未绑定' }}</span>
      <button class="small" @click="openBind('sms', 'bind')" :disabled="!acct.sms.configured || (acct.adminOnly && !!acct.phone)"
        :title="!acct.sms.configured ? '先设置短信' : acct.adminOnly && acct.phone ? '先关闭「只给管理员邮箱和手机号发送」' : ''">{{ acct.phone ? '更换' : '绑定' }}</button>
      <button class="small plain" v-if="acct.phone" @click="openBind('sms', 'unbind')">解绑</button></div>
  </div>
  <div class="group-title">验证码从哪里发出</div>
  <div class="group">
    <div class="row"><div class="grow"><div>发信邮箱（SMTP）</div><div class="small tertiary">{{ mailText }}</div></div><button class="small" @click="openMail">设置</button></div>
    <div class="row"><div class="grow"><div>短信（腾讯云或阿里云）</div><div class="small tertiary">{{ smsText }}</div></div><button class="small" @click="openSMS">设置</button></div>
  </div>
  </template>

  <!-- Bind or unbind -->
  <div class="sheet-mask" v-if="bd.open" @click.self="!bd.busy && (bd.open = false)">
    <div class="sheet" role="dialog" :aria-label="(bd.mode === 'bind' ? '绑定' : '解绑') + (bd.channel === 'email' ? '邮箱' : '手机号')">
      <h2>{{ bd.mode === 'bind' ? (bd.channel === 'email' ? (acct.email ? '更换邮箱' : '绑定邮箱') : (acct.phone ? '更换手机号' : '绑定手机号')) : (bd.channel === 'email' ? '解绑邮箱' : '解绑手机号') }}</h2>
      <template v-if="bd.mode === 'unbind'">
        <p>解绑后不能再用它收验证码登录{{ bd.channel === 'email' ? '，邮箱验证码登录会关闭' : '，短信验证码登录会关闭' }}。</p>
        <div class="group"><div class="row form"><span class="k">账号密码</span><span class="v"><input type="password" v-model="bd.password" autocomplete="current-password" aria-label="账号密码" @keydown.enter="unbind"></span></div></div>
      </template>
      <template v-else-if="bd.step === 1">
        <p>先输入账号密码，再往新的{{ bd.channel === 'email' ? '邮箱' : '手机号' }}发一个验证码，确认是你的。</p>
        <div class="group">
          <div class="row form"><span class="k">{{ bd.channel === 'email' ? '邮箱' : '手机号' }}</span><span class="v"><input v-model="bd.target" :type="bd.channel === 'email' ? 'email' : 'tel'" autocapitalize="off" spellcheck="false"
            :placeholder="bd.channel === 'email' ? 'name@example.com' : '中国大陆号码直接填 11 位'" :aria-label="bd.channel === 'email' ? '邮箱' : '手机号'"></span></div>
          <div class="row form"><span class="k">账号密码</span><span class="v"><input type="password" v-model="bd.password" autocomplete="current-password" aria-label="账号密码" @keydown.enter="bindSend"></span></div>
        </div>
      </template>
      <template v-else>
        <p>验证码已发到 {{ bd.target }}，10 分钟内有效。</p>
        <div class="group"><div class="row form"><span class="k">验证码</span><span class="v"><input v-model="bd.code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" aria-label="验证码" @keydown.enter="bindConfirm"></span></div></div>
      </template>
      <div class="notice" v-if="bd.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ bd.error }}</div>
      <div class="sheet-actions"><button @click="bd.open = false" :disabled="bd.busy">取消</button>
        <button v-if="bd.mode === 'unbind'" class="primary danger" @click="unbind" :disabled="bd.busy || !bd.password">解绑</button>
        <button v-else-if="bd.step === 1" class="primary" @click="bindSend" :disabled="bd.busy || !bd.target.trim() || !bd.password">{{ bd.busy ? '正在发送……' : '发送验证码' }}</button>
        <button v-else class="primary" @click="bindConfirm" :disabled="bd.busy || bd.code.length !== 6">确认绑定</button></div>
    </div>
  </div>

  <!-- SMTP -->
  <div class="sheet-mask" v-if="ml.open" @click.self="!ml.busy && (ml.open = false)">
    <div class="sheet" role="dialog" aria-label="发信邮箱">
      <h2>发信邮箱（SMTP）</h2>
      <p>登录验证码从这个邮箱发出。建议用一个单独的邮箱，不要用收验证码的那个。</p>
      <div class="group">
        <div class="row form"><span class="k">邮箱服务商</span><span class="v"><select v-model="ml.preset" aria-label="邮箱服务商"><option value="">其他（自己填写）</option>
          <option v-for="p in acct.presets" :key="p.id" :value="p.id">{{ p.name }}</option></select>
          <span class="small secondary block" v-if="mailPreset">{{ mailPreset.note }}</span></span></div>
        <div class="row form"><span class="k">SMTP 服务器</span><span class="v"><input v-model="ml.host" placeholder="smtp.qq.com" aria-label="SMTP 服务器" autocapitalize="off" spellcheck="false"></span></div>
        <div class="row form"><span class="k">端口和加密</span><span class="v mail-port"><input type="number" v-model.number="ml.port" min="1" max="65535" aria-label="端口">
          <span class="segmented"><button :class="{ on: ml.security === 'ssl' }" @click="ml.security = 'ssl'">SSL</button><button :class="{ on: ml.security === 'starttls' }" @click="ml.security = 'starttls'">STARTTLS</button><button :class="{ on: ml.security === 'none' }" @click="ml.security = 'none'">不加密</button></span></span></div>
        <div class="row form"><span class="k">邮箱账号</span><span class="v"><input v-model="ml.username" placeholder="you@qq.com" autocomplete="off" aria-label="邮箱账号" autocapitalize="off" spellcheck="false"></span></div>
        <div class="row form"><span class="k">密码或授权码</span><span class="v"><input type="password" v-model="ml.smtpPassword" autocomplete="new-password" :placeholder="acct.mail.hasPassword ? '已保存，不修改就留空' : 'QQ、163 邮箱填授权码'" aria-label="密码或授权码"></span></div>
        <div class="row form"><span class="k">发件人名称</span><span class="v"><input v-model="ml.fromName" placeholder="Miao Panel" aria-label="发件人名称"></span></div>
        <div class="row form"><span class="k">发件地址</span><span class="v"><input v-model="ml.from" :placeholder="ml.username || '不填就用邮箱账号'" aria-label="发件地址" autocapitalize="off" spellcheck="false"></span></div>
      </div>
      <div class="group">
        <div class="row form"><span class="k">发一封测试邮件</span><span class="v login-send"><input v-model="ml.to" type="email" placeholder="收件邮箱" aria-label="测试收件邮箱" autocapitalize="off" spellcheck="false">
          <button @click="mailRun('test')" :disabled="!!ml.busy || !ml.host || !ml.username || !ml.to">{{ ml.busy === 'test' ? '正在发送……' : '发送' }}</button></span></div>
      </div>
      <div class="group"><div class="row form"><span class="k">账号密码</span><span class="v"><input type="password" v-model="ml.current" autocomplete="current-password" placeholder="保存或清除要输入 Miao Panel 的登录密码" aria-label="账号密码"></span></div></div>
      <div class="notice" v-if="ml.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ ml.error }}</div>
      <div class="notice" v-if="ml.ok"><ui-icon name="check" class="st-ok"></ui-icon>{{ ml.ok }}</div>
      <div class="sheet-actions"><button class="plain destructive" v-if="acct.mail.configured" @click="mailRun('clear')" :disabled="!!ml.busy || !ml.current">清除设置</button><span class="grow"></span>
        <button @click="ml.open = false" :disabled="!!ml.busy">取消</button>
        <button class="primary" @click="mailRun('save')" :disabled="!!ml.busy || !ml.current || !ml.host || !ml.username">{{ ml.busy === 'save' ? '正在保存……' : '保存' }}</button></div>
    </div>
  </div>

  <!-- SMS: Tencent Cloud or Alibaba Cloud -->
  <div class="sheet-mask" v-if="sm.open" @click.self="!sm.busy && (sm.open = false)">
    <div class="sheet" role="dialog" aria-label="短信">
      <h2>短信</h2>
      <div class="segmented sms-provider" role="radiogroup" aria-label="短信服务商">
        <button role="radio" :aria-checked="sm.provider === 'tencent'" :class="{ on: sm.provider === 'tencent' }" @click="sm.provider = 'tencent'">腾讯云短信</button>
        <button role="radio" :aria-checked="sm.provider === 'aliyun'" :class="{ on: sm.provider === 'aliyun' }" @click="sm.provider = 'aliyun'">阿里云短信</button></div>
      <p v-if="sm.provider === 'tencent'">用「设置 → 腾讯云」里的密钥发送（子账号要有 QcloudSMSFullAccess 权限）。先在腾讯云「短信」控制台创建应用、申请签名和「验证码」类正文模板，审核通过后填到这里。</p>
      <p v-else>用一个阿里云 RAM 用户的 AccessKey 发送（只给它 AliyunDysmsFullAccess 权限，不要用主账号的）。先在阿里云「短信服务」控制台申请签名和「验证码」类模板，审核通过后填到这里。</p>
      <div class="notice" v-if="sm.provider === 'tencent' && !acct.sms.keys"><ui-icon name="warn" class="st-warn"></ui-icon>还没有填写腾讯云密钥：先在上面的「腾讯云」里填好，或者改用阿里云短信。</div>
      <div class="group" v-if="sm.provider === 'tencent'">
        <div class="row form"><span class="k">SDK AppID</span><span class="v"><input v-model="sm.appId" placeholder="1400000000" inputmode="numeric" aria-label="SDK AppID"><span class="small secondary block">「应用管理 → 应用列表」里</span></span></div>
        <div class="row form"><span class="k">签名</span><span class="v"><input v-model="sm.sign" placeholder="喵面板" aria-label="签名"><span class="small secondary block">审核通过的签名内容，不带【】</span></span></div>
        <div class="row form"><span class="k">模板 ID</span><span class="v"><input v-model="sm.template" placeholder="1234567" inputmode="numeric" aria-label="模板 ID"></span></div>
        <div class="row form"><span class="k">模板里的变量</span><span class="v"><span class="segmented"><button :class="{ on: sm.params === 1 }" @click="sm.params = 1">1 个：验证码</button><button :class="{ on: sm.params === 2 }" @click="sm.params = 2">2 个：验证码、分钟数</button></span>
          <span class="small secondary block">例如「您的验证码为：{1}，{2}分钟内有效，请勿泄露。」是 2 个</span></span></div>
        <div class="row form"><span class="k">地域</span><span class="v"><select v-model="sm.region" aria-label="地域"><option v-for="r in SMS_REGIONS" :key="r[0]" :value="r[0]">{{ r[1] }}（{{ r[0] }}）</option></select></span></div>
      </div>
      <div class="group" v-else>
        <div class="row form"><span class="k">AccessKey ID</span><span class="v"><input v-model="sm.accessKeyId" placeholder="LTAI…" autocomplete="off" aria-label="AccessKey ID" autocapitalize="off" spellcheck="false"></span></div>
        <div class="row form"><span class="k">AccessKey Secret</span><span class="v"><input type="password" v-model="sm.accessKeySecret" autocomplete="new-password"
          :placeholder="acct.sms.hasSecret && acct.sms.provider === 'aliyun' ? '已保存，不修改就留空' : '创建 AccessKey 时只显示一次'" aria-label="AccessKey Secret"></span></div>
        <div class="row form"><span class="k">签名</span><span class="v"><input v-model="sm.sign" placeholder="喵面板" aria-label="签名"><span class="small secondary block">审核通过的签名名称</span></span></div>
        <div class="row form"><span class="k">模板 CODE</span><span class="v"><input v-model="sm.template" placeholder="SMS_123456789" aria-label="模板 CODE" autocapitalize="off" spellcheck="false"></span></div>
        <div class="row form"><span class="k">验证码变量</span><span class="v"><input v-model="sm.codeVar" placeholder="code" aria-label="验证码变量名" autocapitalize="off" spellcheck="false">
          <span class="small secondary block">模板「您的验证码为：\${code}，请勿泄露」里是 code</span></span></div>
        <div class="row form"><span class="k">分钟数变量</span><span class="v"><input v-model="sm.minutesVar" placeholder="模板里没有就不填" aria-label="分钟数变量名" autocapitalize="off" spellcheck="false">
          <span class="small secondary block">模板里有「\${min} 分钟内有效」这样的变量才填（这里就填 min）。验证码 10 分钟内有效，模板里直接写了分钟数的，请写 10 分钟</span></span></div>
      </div>
      <div class="group">
        <div class="row form"><span class="k">每天最多发</span><span class="v"><input type="number" v-model.number="sm.dailyLimit" min="1" max="500" aria-label="每天最多发多少条">
          <span class="small secondary block">条。短信按条收费，防止被人刷</span></span></div>
        <div class="row form"><span class="k">发一条测试短信</span><span class="v login-send"><input v-model="sm.phone" type="tel" placeholder="手机号" aria-label="测试手机号">
          <button @click="smsRun('test')" :disabled="!!sm.busy || !smsFilled || !sm.phone">{{ sm.busy === 'test' ? '正在发送……' : '发送' }}</button></span></div>
      </div>
      <div class="group"><div class="row form"><span class="k">账号密码</span><span class="v"><input type="password" v-model="sm.current" autocomplete="current-password" placeholder="保存或清除要输入 Miao Panel 的登录密码" aria-label="账号密码"></span></div></div>
      <div class="notice" v-if="sm.error"><ui-icon name="alert" class="st-crit"></ui-icon>{{ sm.error }}</div>
      <div class="notice" v-if="sm.ok"><ui-icon name="check" class="st-ok"></ui-icon>{{ sm.ok }}</div>
      <div class="sheet-actions"><button class="plain destructive" v-if="acct.sms.configured" @click="smsRun('clear')" :disabled="!!sm.busy || !sm.current">清除设置</button><span class="grow"></span>
        <button @click="sm.open = false" :disabled="!!sm.busy">取消</button>
        <button class="primary" @click="smsRun('save')" :disabled="!!sm.busy || !sm.current || !smsFilled">{{ sm.busy === 'save' ? '正在保存……' : '保存' }}</button></div>
    </div>
  </div>

  <div class="group-title" v-if="acct">登录的设备</div>
  <div class="group" v-if="acct">
    <div class="row" v-for="s in acct.sessions" :key="s.key">
      <ui-icon name="server"></ui-icon>
      <div class="grow"><div>{{ uaText(s.ua) }} <span class="tag on" v-if="s.current">当前</span></div>
        <div class="small tertiary">{{ s.ip }} · 最近使用 {{ when(s.seenAt) }} · 登录于 {{ when(s.createdAt) }}</div></div>
      <button class="small" v-if="!s.current" @click="endSession(s)">退出</button>
    </div>
    <div class="row"><span class="grow small tertiary">3 天没有使用，或者登录满 30 天，会自动退出。</span><button class="small destructive" @click="logout">退出登录</button></div>
  </div>`,
};
