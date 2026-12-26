/* Web SSH terminal tabs powered by vendored xterm.js. */
import { api, notify } from './api-client.js';
const { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick, inject, provide } = Vue;

let xtermLoading = null;
function loadXterm() {
  if (!xtermLoading) {
    const script = src => new Promise((ok, bad) => {
      const el = document.createElement('script');
      el.src = src; el.onload = ok; el.onerror = () => bad(new Error('终端组件加载失败'));
      document.head.appendChild(el);
    });
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'xterm/xterm.css';
    document.head.appendChild(css);
    xtermLoading = script('xterm/xterm.js').then(() => script('xterm/addon-fit.js'));
    xtermLoading.catch(() => { xtermLoading = null; });
  }
  return xtermLoading;
}
const TERM_THEME = {
  background: '#1c1c1e', foreground: '#e8e8ed', cursor: '#0a84ff', cursorAccent: '#1c1c1e',
  selectionBackground: 'rgba(10, 132, 255, 0.35)',
};

// Terminals on servers, one tab each. They are the user's own hands on
// the server: nothing typed here goes through the AI or the checklists.
export const TerminalPage = {
  props: { servers: { type: Array, default: () => [] }, active: Boolean, request: Object },
  setup(props) {
    const tabs = ref([]); // {key, id, serverId, name, state: connecting|open|ended|error, error}
    const current = ref('');
    const pick = ref(props.servers.length ? props.servers[0].id : 0);
    watch(() => props.servers, list => { if (!list.some(s => s.id === pick.value)) pick.value = list.length ? list[0].id : 0; });
    const live = new Map(); // key -> {term, fit, ctl, queue, sending, ro, el}
    let n = 0;
    const tabOf = key => tabs.value.find(t => t.key === key);

    function setBox(key, el) { if (el) { const l = live.get(key) || {}; l.el = el; live.set(key, l); } }
    function fitNow(key) {
      const l = live.get(key);
      if (l && l.fit && l.el && l.el.offsetWidth > 0) { try { l.fit.fit(); } catch { /* not laid out yet */ } }
    }
    async function makeTerm(key) {
      await loadXterm();
      await nextTick();
      const l = live.get(key);
      const term = new window.Terminal({
        fontFamily: '"SF Mono", Menlo, Consolas, "Cascadia Mono", "Microsoft YaHei Mono", monospace',
        fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: TERM_THEME, allowProposedApi: false,
      });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(l.el);
      // Ctrl+C copies when something is selected (like Windows Terminal);
      // Ctrl+V pastes through the browser.
      term.attachCustomKeyEventHandler(e => {
        if (e.type !== 'keydown' || !e.ctrlKey) return true;
        const k = e.key.toLowerCase();
        if (k === 'c' && (term.hasSelection() || e.shiftKey)) {
          if (term.hasSelection() && navigator.clipboard) navigator.clipboard.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
          return false;
        }
        if (k === 'v') return false;
        return true;
      });
      Object.assign(l, { term, fit, queue: '', sending: false });
      l.ro = new ResizeObserver(() => fitNow(key));
      l.ro.observe(l.el);
      fitNow(key);
      let timer = null;
      term.onResize(({ cols, rows }) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const t = tabOf(key);
          if (t && t.id && t.state === 'open') api('POST', `/api/terminals/${t.id}/resize`, { cols, rows }).catch(() => {});
        }, 150);
      });
      term.onData(d => send(key, d));
      return l;
    }
    function send(key, data) {
      const l = live.get(key), t = tabOf(key);
      // Typing still reaches the shell while the output reconnects.
      if (!l || !t || !(t.state === 'open' || t.state === 'reconnecting')) return;
      l.queue += data;
      if (!l.sending) flush(key);
    }
    async function flush(key) {
      const l = live.get(key), t = tabOf(key);
      l.sending = true;
      while (l.queue && t && (t.state === 'open' || t.state === 'reconnecting')) {
        const data = l.queue;
        l.queue = '';
        try { await api('POST', `/api/terminals/${t.id}/input`, { data }); }
        catch { l.queue = ''; break; }
      }
      l.sending = false;
    }
    // attach streams the terminal's output into the tab. The stream is
    // server-sent events: output in base64 with its offset as the id,
    // "reset" when the replay does not start where we asked, a ping every
    // 15 seconds, "end" when the shell has ended. When the stream drops
    // while the shell is still running (a proxy timing out, the network
    // changing, a laptop waking up) it picks up again from the last
    // offset, so nothing is lost or printed twice.
    async function attach(key) {
      const t = tabOf(key), l = live.get(key);
      if (!t || !l || !t.id) return;
      if (l.ctl) l.ctl.abort();
      clearTimeout(l.retry);
      const ctl = new AbortController();
      l.ctl = ctl;
      let heard = Date.now(), ended = false, gone = '';
      // A connection that went quiet without closing (pings stopped).
      const watch = setInterval(() => { if (Date.now() - heard > 40000) ctl.abort(); }, 5000);
      try {
        const from = l.offset == null ? -1 : l.offset;
        const res = await fetch(`/api/terminals/${t.id}/output?from=${from}`, { headers: { 'X-Miao': '1' }, credentials: 'same-origin', signal: ctl.signal });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          // 400: the terminal is gone on the server; anything else may pass.
          if (res.status === 400) gone = d.error || '会话已结束';
          else if (res.status === 401 && window.MIAO_MODE === 'server') { location.reload(); return; }
          throw new Error(d.error || `连接失败（${res.status}）`);
        }
        t.state = 'open'; t.error = ''; l.tries = 0;
        const reader = res.body.getReader(), dec = new TextDecoder();
        let text = '', ev = {};
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          heard = Date.now();
          text += dec.decode(value, { stream: true });
          let i;
          while ((i = text.indexOf('\n')) >= 0) {
            const line = text.slice(0, i);
            text = text.slice(i + 1);
            if (line === '') {
              if (ev.event === 'reset') l.term.reset();
              else if (ev.event === 'end') ended = true;
              else if (ev.data) {
                const bin = atob(ev.data), bytes = new Uint8Array(bin.length);
                for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
                l.term.write(bytes);
                if (ev.id) l.offset = Number(ev.id);
              }
              ev = {};
            } else if (line[0] !== ':') {
              const c = line.indexOf(':');
              ev[c < 0 ? line : line.slice(0, c)] = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
            }
          }
        }
      } catch (e) {
        if (e.name === 'AbortError' && l.ctl !== ctl) return; // replaced or closed
        if (!gone) t.error = e.name === 'AbortError' ? '连接没有响应' : e.message;
      } finally {
        clearInterval(watch);
      }
      if (l.ctl !== ctl || !tabOf(key)) return;
      if (ended || gone) { t.state = 'ended'; t.error = gone && !ended ? gone : ''; return; }
      // Dropped: try again, soon at first, then less often.
      t.state = 'reconnecting';
      const wait = Math.min(1000 * 2 ** (l.tries || 0), 15000);
      l.tries = (l.tries || 0) + 1;
      l.retry = setTimeout(() => { if (tabOf(key) && t.state === 'reconnecting') attach(key); }, wait);
    }
    // Back online or back to the page: reconnect now rather than after the wait.
    function retryNow() {
      for (const t of tabs.value) if (t.state === 'reconnecting') { const l = live.get(t.key); if (l) l.tries = 0; attach(t.key); }
    }
    const onVisible = () => { if (document.visibilityState === 'visible') retryNow(); };
    window.addEventListener('online', retryNow);
    document.addEventListener('visibilitychange', onVisible);
    async function open(serverId) {
      const sv = props.servers.find(s => s.id === serverId);
      if (!sv) return;
      const key = 'k' + (++n);
      tabs.value.push({ key, id: '', serverId, name: sv.name, state: 'connecting', error: '' });
      current.value = key;
      await connect(key);
    }
    async function connect(key) {
      const t = tabOf(key);
      t.state = 'connecting'; t.error = '';
      try {
        const l = live.get(key) && live.get(key).term ? live.get(key) : await makeTerm(key);
        const v = await api('POST', `/api/servers/${t.serverId}/terminal`, { cols: l.term.cols, rows: l.term.rows });
        // Closed while it was connecting: end the new one on the server too.
        if (!tabOf(key)) { api('DELETE', `/api/terminals/${v.id}`).catch(() => {}); return; }
        t.id = v.id;
        l.offset = 0; // a new shell: keep what the tab already shows
        l.tries = 0;
        attach(key);
        l.term.focus();
      } catch (e) { if (tabOf(key)) { t.state = 'error'; t.error = e.message; } }
    }
    // The button on a tab that ended or failed: pick up the same shell if
    // it is still running on the server, otherwise start a new one.
    async function reconnect(key) {
      const t = tabOf(key), l = live.get(key);
      if (!t) return;
      if (t.id && l && l.term && t.state !== 'ended') {
        l.tries = 0;
        t.state = 'reconnecting';
        attach(key);
        return;
      }
      if (l && l.term) l.term.write('\r\n\x1b[90m[重新连接……]\x1b[0m\r\n');
      connect(key);
    }
    async function close(key) {
      const t = tabOf(key);
      if (!t) return;
      if ((t.state === 'open' || t.state === 'reconnecting') && !confirm(`关闭「${t.name}」的终端？正在运行的命令会被结束。`)) return;
      const l = live.get(key);
      if (l) {
        clearTimeout(l.retry);
        const ctl = l.ctl;
        l.ctl = null;
        if (ctl) ctl.abort();
        if (l.ro) l.ro.disconnect();
        if (l.term) l.term.dispose();
        live.delete(key);
      }
      if (t.id && t.state !== 'ended') api('DELETE', `/api/terminals/${t.id}`).catch(() => {});
      const i = tabs.value.indexOf(t);
      tabs.value.splice(i, 1);
      if (current.value === key) current.value = tabs.value.length ? tabs.value[Math.max(0, i - 1)].key : '';
    }
    function show(key) {
      current.value = key;
      nextTick(() => { fitNow(key); const l = live.get(key); if (l && l.term) l.term.focus(); });
    }
    // Terminals still open on the server (e.g. after the page reloaded).
    onMounted(async () => {
      try {
        const list = await api('GET', '/api/terminals');
        for (const v of list.filter(v => !v.ended)) {
          const key = 'k' + (++n);
          tabs.value.push({ key, id: v.id, serverId: v.serverId, name: v.serverName, state: 'connecting', error: '' });
          current.value = key;
          await makeTerm(key);
          attach(key);
        }
      } catch { /* none to restore */ }
      if (props.request) onRequest(props.request);
    });
    function onRequest(r) {
      if (!r) return;
      const existing = tabs.value.find(t => t.serverId === r.serverId && (t.state === 'open' || t.state === 'reconnecting'));
      if (existing) show(existing.key); else open(r.serverId);
    }
    watch(() => props.request, onRequest);
    watch(() => props.active, on => { if (on && current.value) show(current.value); });
    onUnmounted(() => {
      window.removeEventListener('online', retryNow);
      document.removeEventListener('visibilitychange', onVisible);
      for (const [, l] of live) { clearTimeout(l.retry); const ctl = l.ctl; l.ctl = null; if (ctl) ctl.abort(); if (l.ro) l.ro.disconnect(); if (l.term) l.term.dispose(); }
    });
    const stateText = t => ({ connecting: '正在连接……', reconnecting: '重新连接中……', ended: '已结束', error: '出错' }[t.state] || '');
    return { tabs, current, pick, setBox, open, close, show, reconnect, stateText };
  },
  template: `
  <div class="term-page">
    <div class="term-bar">
      <div class="term-tabs" role="tablist">
        <div v-for="t in tabs" :key="t.key" class="term-tab" :class="{on: current === t.key, off: t.state !== 'open'}" role="tab" :aria-selected="current === t.key" @click="show(t.key)">
          <ui-icon name="prompt"></ui-icon><span class="name">{{ t.name }}</span><span class="small tertiary" v-if="stateText(t)">{{ stateText(t) }}</span>
          <button class="plain icon-only" title="关闭" aria-label="关闭终端" @click.stop="close(t.key)"><ui-icon name="close"></ui-icon></button>
        </div>
      </div>
      <span class="grow"></span>
      <select v-model="pick" aria-label="服务器" v-if="servers.length > 1"><option v-for="s in servers" :key="s.id" :value="s.id">{{ s.name }}</option></select>
      <button @click="open(pick)" :disabled="!pick"><ui-icon name="plus"></ui-icon>新建终端</button>
    </div>
    <div class="term-body">
      <div class="term-empty" v-if="!tabs.length">
        <ui-icon name="prompt" class="lg"></ui-icon>
        <p v-if="servers.length">选择服务器，打开一个命令行终端（SSH），可以直接在服务器上敲命令。</p>
        <p v-else>先在左边添加服务器。</p>
        <div class="term-picks"><button v-for="s in servers" :key="s.id" @click="open(s.id)">{{ s.name }}</button></div>
        <p class="small tertiary">终端里的命令直接在服务器上执行，不经过 AI 检查，也不会自动备份，请确认后再回车。</p>
      </div>
      <div v-for="t in tabs" :key="t.key" class="term-wrap" v-show="current === t.key">
        <div class="term-box" :ref="el => setBox(t.key, el)"></div>
        <div class="term-note" v-if="t.state === 'reconnecting'" role="status">连接断了，正在重新连接{{ t.error ? '（' + t.error + '）' : '' }}……<button class="plain" @click="reconnect(t.key)">现在重试</button></div>
        <div class="term-over" v-if="t.state === 'error' || t.state === 'ended'">
          <span :class="t.state === 'error' ? 'st-crit' : ''">{{ t.state === 'error' ? t.error : (t.error || '会话已结束') }}</span>
          <button @click="reconnect(t.key)"><ui-icon name="refresh"></ui-icon>重新连接</button>
        </div>
      </div>
    </div>
  </div>`,
};
