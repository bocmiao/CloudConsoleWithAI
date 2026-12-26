// Package api serves the web UI and its JSON API.
//
// On the desktop the server only listens on the loopback interface. Every
// API request must carry the session cookie issued by /auth (the launcher
// opens that URL with a one-time token) plus an X-Miao header, and a Host
// header naming the loopback address, so other local programs, web pages
// and DNS-rebinding tricks cannot drive it.
//
// The web edition (NewServer) is reached from anywhere: the cookie is a
// login session from package auth instead, and the X-Miao header, which a
// page on another site cannot add without the browser asking first, still
// guards every call.
package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/ai"
	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/auth"
	"github.com/bocmiao/CloudConsoleWithAI/internal/webui"
)

const cookieName = "miao_session"

// Server is the HTTP handler.
type Server struct {
	app            *app.App
	token          string         // desktop: the one login, made at start
	port           int            // desktop: the loopback port
	auth           *auth.Service  // web edition: accounts and sessions
	trustedProxies []netip.Prefix // additional reverse proxies; loopback is always trusted
	version        string
	mux            *http.ServeMux

	dlMu sync.Mutex
	dl   map[string]download // one-time download links
}

type download struct {
	server  int64
	path    string
	diag    bool // the diagnostics bundle, not a server's file
	expires time.Time
}

// New builds the desktop handler. port is the port the listener is bound to.
func New(a *app.App, token string, port int, version string) *Server {
	s := &Server{app: a, token: token, port: port, version: version}
	s.routes()
	s.mux.HandleFunc("GET /auth", s.handleAuth)
	return s
}

// NewServer builds the web edition's handler: people log in with the
// account from package auth.
func NewServer(a *app.App, au *auth.Service, version string) *Server {
	s := &Server{app: a, auth: au, version: version}
	s.routes()
	return s
}

func (s *Server) routes() {
	s.mux = http.NewServeMux()
	s.mux.Handle("GET /", webui.Handler())
	s.mux.HandleFunc("GET /status/{token}", s.publicStatusPage)
	s.authRoutes()

	api := func(pattern string, h func(w http.ResponseWriter, r *http.Request) (any, error)) {
		s.mux.HandleFunc(pattern, s.guard(s.marksChange(pattern, h)))
	}
	// Bodies bigger than the usual 1 MB: an edited file, an upload.
	big := func(pattern string, limit int64, h func(w http.ResponseWriter, r *http.Request) (any, error)) {
		s.mux.HandleFunc(pattern, s.guardN(limit, s.marksChange(pattern, h)))
	}
	api("GET /api/servers/{id}/files", s.listFiles)
	api("GET /api/servers/{id}/files/text", s.readFileText)
	api("GET /api/servers/{id}/files/tail", s.tailFile)
	big("PUT /api/servers/{id}/files/text", 6<<20, s.writeFileText)
	big("POST /api/servers/{id}/files/upload", 0, s.uploadFiles)
	api("POST /api/servers/{id}/files/op", s.fileOp)
	api("POST /api/servers/{id}/files/link", s.downloadLink)
	api("GET /api/cos/buckets", s.cosBuckets)
	api("GET /api/cos/bucket", s.cosBucket)
	api("GET /api/cos/usage", s.cosUsage)
	api("GET /api/cos/objects", s.cosObjects)
	big("PUT /api/cos/object", 0, s.cosUpload)
	api("POST /api/cos/folder", s.cosFolder)
	api("POST /api/cos/delete", s.cosDelete)
	api("POST /api/cos/rename", s.cosRename)
	api("POST /api/cos/link", s.cosLink)
	api("POST /api/cos/plan", s.cosPlan)
	s.mux.HandleFunc("GET /dl/{token}", s.downloadFile)
	api("GET /api/info", s.info)
	api("GET /api/servers", s.listServers)
	api("POST /api/servers", s.addServer)
	api("DELETE /api/servers/{id}", s.deleteServer)
	api("POST /api/servers/{id}/test", s.testServer)
	api("POST /api/servers/{id}/discover", s.discoverServer)
	api("GET /api/servers/{id}/profile", s.serverProfile)
	api("GET /api/ai/presets", s.presets)
	api("GET /api/settings/ai", s.getAISettings)
	api("PUT /api/settings/ai", s.putAISettings)
	api("POST /api/settings/ai/test", s.testAI)
	api("GET /api/certificates", s.getCertificates)
	api("GET /api/certificates/tencent", s.tencentSSLCerts)
	api("GET /api/settings/free-command", s.getFreeCommand)
	api("PUT /api/settings/free-command", s.putFreeCommand)
	api("GET /api/settings/tencent", s.getTencent)
	api("PUT /api/settings/tencent", s.putTencent)
	api("DELETE /api/settings/tencent", s.deleteTencent)
	api("POST /api/settings/tencent/test", s.testTencent)
	api("GET /api/tencent/servers", s.tencentServers)
	api("GET /api/servers/{id}/cloud", s.serverCloud)
	api("GET /api/tencent/servers/{region}/{instance}", s.cloudDetail)
	api("POST /api/tencent/servers/plan", s.cloudPlan)
	api("GET /api/settings/aliyun", s.getAliyun)
	api("PUT /api/settings/aliyun", s.putAliyun)
	api("DELETE /api/settings/aliyun", s.deleteAliyun)
	api("POST /api/settings/aliyun/test", s.testAliyun)
	api("GET /api/aliyun/servers", s.aliyunServers)
	api("GET /api/aliyun/servers/{region}/{instance}", s.aliyunDetail)
	api("POST /api/aliyun/servers/plan", s.aliyunPlan)
	api("GET /api/settings/cloudflare", s.getCloudflare)
	api("PUT /api/settings/cloudflare", s.putCloudflare)
	api("DELETE /api/settings/cloudflare", s.deleteCloudflare)
	api("POST /api/settings/cloudflare/test", s.testCloudflare)
	api("GET /api/cloudflare/zones", s.cloudflareZones)
	api("POST /api/cloudflare/plan", s.cloudflarePlan)
	api("GET /api/cloud/audit", s.cloudAudit)
	api("POST /api/cloud/audit/plan", s.cloudAuditPlan)
	api("POST /api/sites/migrate-plan", s.siteMigratePlan)
	api("GET /api/cloud/account", s.cloudAccount)
	api("GET /api/cdn", s.cdnDomains)
	api("GET /api/cloud/alarms", s.cloudAlarms)
	api("POST /api/cdn/plan", s.cdnPlan)
	api("POST /api/certificates/free/plan", s.freeCertPlan)
	api("POST /api/servers/{id}/security/plan", s.serverSecurityPlan)
	api("GET /api/servers/{id}/databases", s.serverDatabases)
	api("GET /api/update", s.updateStatus)
	api("GET /api/preload", s.preloadStatus)
	api("PUT /api/preload", s.setPreload)
	api("POST /api/preload/run", s.runPreload)
	api("POST /api/update/check", s.updateCheck)
	api("PUT /api/update/settings", s.updateSettings)
	api("POST /api/update/apply", s.updateApply)
	api("POST /api/diagnostics/link", s.diagnosticsLink)
	api("POST /api/servers/{id}/apps/plan", s.serverAppsPlan)
	api("GET /api/visits/sources", s.visitSources)
	api("GET /api/visits", s.getVisits)
	api("GET /api/baize/settings", s.getBaizeSettings)
	api("PUT /api/baize/settings", s.putBaizeSettings)
	api("DELETE /api/baize/settings", s.deleteBaizeSettings)
	api("GET /api/baize/stats", s.getBaizeStats)
	api("GET /api/visits/blocked", s.blockedIPs)
	api("POST /api/visits/block", s.blockIPs)
	api("POST /api/servers/{id}/realip", s.proposeRealIP)
	api("GET /api/overview", s.overview)
	api("GET /api/monitor", s.monitor)
	api("GET /api/statuspage", s.getStatusPage)
	api("PUT /api/statuspage", s.saveStatusPage)
	api("PUT /api/monitor/settings", s.monitorSettings)
	api("POST /api/monitor/check", s.monitorCheck)
	api("GET /api/monitor/site", s.monitorSite)
	api("GET /api/servers/{id}/metrics", s.serverMetrics)
	api("GET /api/websites", s.websites)
	api("GET /api/servers/{id}/websites/{sid}", s.website)
	api("GET /api/servers/{id}/websites/{sid}/log", s.websiteLog)
	api("GET /api/servers/{id}/websites/{sid}/rewrite", s.websiteRewrite)
	api("GET /api/servers/{id}/websites/{sid}/backups", s.websiteBackups)
	api("POST /api/servers/{id}/websites/{sid}/backups/{bid}/fetch", s.websiteBackupFetch)
	big("POST /api/websites/plan", 1<<20, s.websitePlan)
	api("POST /api/eo/cache/plan", s.eoCachePlan)
	api("GET /api/dns/domains", s.dnsDomains)
	api("GET /api/dns/records", s.dnsRecords)
	api("GET /api/dns/lines", s.dnsLines)
	api("POST /api/dns/plan", s.dnsPlan)
	api("POST /api/visits/unblock", s.unblockIPs)
	api("POST /api/visits/judge", s.judgeIPs)
	api("POST /api/servers/{id}/terminal", s.openTerminal)
	api("GET /api/terminals", s.listTerminals)
	api("GET /api/terminals/{tid}/output", s.terminalOutput)
	api("POST /api/terminals/{tid}/input", s.terminalInput)
	api("POST /api/terminals/{tid}/resize", s.resizeTerminal)
	api("DELETE /api/terminals/{tid}", s.closeTerminal)
	api("GET /api/notices", s.notices)
	api("GET /api/notices/unread", s.unreadNotices)
	api("PUT /api/notices/settings", s.saveNoticeSettings)
	api("PUT /api/notices/webhook", s.saveWebhook)
	api("POST /api/notices/test", s.testWebhook)
	api("POST /api/notices/read", s.readNotices)
	api("POST /api/notices/report", s.reportNow)
	api("GET /api/autoblock", s.autoBlock)
	api("PUT /api/autoblock", s.saveAutoBlock)
	api("POST /api/autoblock/run", s.runAutoBlock)
	api("GET /api/eo/sites", s.eoSites)
	api("GET /api/eo/protection", s.eoProtection)
	api("POST /api/eo/protection/plan", s.eoProtectionPlan)
	api("GET /api/eo/analytics", s.eoAnalytics)
	api("POST /api/chat", s.chat)
	api("POST /api/chat/stream", s.chatStream)
	api("POST /api/chat/stop", s.chatStop)
	api("GET /api/conversations", s.conversations)
	api("GET /api/conversations/{id}", s.conversation)
	api("DELETE /api/conversations/{id}", s.deleteConversation)
	api("GET /api/plans", s.plans)
	api("GET /api/plans/{id}", s.plan)
	api("POST /api/plans/{id}/execute", s.executePlan)
	api("POST /api/plans/{id}/steps/{idx}/undo", s.undoStep)
	api("POST /api/plans/{id}/undo", s.undoPlan)
	api("DELETE /api/plans/{id}", s.deletePlan)
	api("POST /api/plans/clear", s.clearPlans)
	api("GET /api/exec", s.execLogs)
	api("GET /api/exec/{id}", s.execEntry)
	api("POST /api/exec/{id}/rollback", s.rollback)
	api("GET /api/servers/{id}/onepanel", s.getOnePanel)
	api("PUT /api/servers/{id}/onepanel", s.putOnePanel)
	api("POST /api/servers/{id}/onepanel/test", s.testOnePanel)
	api("GET /api/servers/{id}/btpanel", s.getBT)
	api("PUT /api/servers/{id}/btpanel", s.putBT)
	api("POST /api/servers/{id}/btpanel/test", s.testBT)
	api("GET /api/audit", s.audit)
	api("GET /api/usage", s.usage)
}

func (s *Server) hostAllowed(host string) bool {
	h, p, err := net.SplitHostPort(host)
	if err != nil || p != strconv.Itoa(s.port) {
		return false
	}
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

// ServeHTTP rejects requests whose Host is not our loopback address (on
// the desktop) and sets the security headers.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.auth == nil && !s.hostAllowed(r.Host) {
		http.Error(w, "forbidden host", http.StatusForbidden)
		return
	}
	if s.auth != nil && s.https(r) {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000")
	}
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy",
		"default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'")
	s.mux.ServeHTTP(w, r)
}

func (s *Server) handleAuth(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.URL.Query().Get("token")), []byte(s.token)) != 1 {
		http.Error(w, "链接已失效，请从 Miao Panel 窗口里重新打开。", http.StatusForbidden)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: s.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, "/", http.StatusFound)
}

type apiError struct {
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) guard(h func(w http.ResponseWriter, r *http.Request) (any, error)) http.HandlerFunc {
	return s.guardN(1<<20, h)
}

// guardN is guard with a body limit; 0 means none (uploads are streamed).
func (s *Server) guardN(limit int64, h func(w http.ResponseWriter, r *http.Request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Miao") != "1" || !s.loggedIn(r) {
			if s.auth != nil {
				writeJSON(w, http.StatusUnauthorized, apiError{Error: "请先登录", Code: "login"})
			} else {
				writeJSON(w, http.StatusUnauthorized, apiError{Error: "登录已失效，请从 Miao Panel 窗口里重新打开页面。"})
			}
			return
		}
		s.respond(w, r, limit, h)
	}
}

// respond runs a handler and writes its answer or error.
func (s *Server) respond(w http.ResponseWriter, r *http.Request, limit int64, h func(w http.ResponseWriter, r *http.Request) (any, error)) {
	if limit > 0 {
		r.Body = http.MaxBytesReader(w, r.Body, limit)
	}
	v, err := h(w, r)
	if _, ok := v.(streamed); ok && err == nil {
		return // the handler wrote the response itself
	}
	if err != nil {
		var ue *app.UserError
		var ae *auth.Error
		switch {
		case errors.As(err, &ue):
			writeJSON(w, http.StatusBadRequest, apiError{Error: ue.Msg, Code: ue.Code})
		case errors.As(err, &ae) && ae.Code == "locked":
			writeJSON(w, http.StatusTooManyRequests, apiError{Error: ae.Msg, Code: ae.Code})
		case errors.As(err, &ae):
			writeJSON(w, http.StatusBadRequest, apiError{Error: ae.Msg, Code: ae.Code})
		case errors.Is(err, context.DeadlineExceeded):
			writeJSON(w, http.StatusGatewayTimeout, apiError{Error: "操作超时了，请稍后再试。"})
		default:
			writeJSON(w, http.StatusInternalServerError, apiError{Error: "出错了：" + err.Error()})
		}
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func decode(r *http.Request, v any) error {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		return &app.UserError{Msg: "请求格式不对"}
	}
	return nil
}

func pathID(r *http.Request) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		return 0, &app.UserError{Msg: "服务器编号不对"}
	}
	return id, nil
}

func siteID(r *http.Request) (uint, error) {
	n, err := strconv.ParseUint(r.PathValue("sid"), 10, 32)
	if err != nil || n == 0 {
		return 0, &app.UserError{Msg: "网站编号不对"}
	}
	return uint(n), nil
}

func (s *Server) monitor(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.MonitorPage(r.Context())
}

func (s *Server) monitorSettings(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.MonitorSettings
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveMonitorSettings(req)
}

func (s *Server) monitorCheck(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.CheckNow(r.Context())
}

func (s *Server) monitorSite(_ http.ResponseWriter, r *http.Request) (any, error) {
	hours, _ := strconv.Atoi(r.URL.Query().Get("hours"))
	return s.app.SiteHistory(r.URL.Query().Get("url"), hours)
}

func (s *Server) serverMetrics(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	hours, _ := strconv.Atoi(r.URL.Query().Get("hours"))
	return s.app.ServerHistory(id, hours)
}

func (s *Server) overview(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.Overview(r.Context())
}

func (s *Server) websites(w http.ResponseWriter, r *http.Request) (any, error) {
	server, _ := strconv.ParseInt(r.URL.Query().Get("server"), 10, 64)
	v, m, err := s.app.WebsitesPage(r.Context(), server, pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) website(w http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	sid, err := siteID(r)
	if err != nil {
		return nil, err
	}
	v, m, err := s.app.WebsitePage(r.Context(), id, sid, pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) websiteBackups(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	sid, err := siteID(r)
	if err != nil {
		return nil, err
	}
	return s.app.SiteBackups(r.Context(), id, sid)
}

// websiteBackupFetch gets a backup's file ready on the server and returns
// its path, which the page then downloads like any file.
func (s *Server) websiteBackupFetch(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	sid, err := siteID(r)
	if err != nil {
		return nil, err
	}
	bid, err := strconv.ParseUint(r.PathValue("bid"), 10, 64)
	if err != nil {
		return nil, &app.UserError{Msg: "备份编号不对"}
	}
	path, err := s.app.BackupPath(r.Context(), id, sid, uint(bid))
	return map[string]string{"path": path}, err
}

func (s *Server) websiteLog(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	sid, err := siteID(r)
	if err != nil {
		return nil, err
	}
	lines, _ := strconv.Atoi(r.URL.Query().Get("lines"))
	return s.app.WebsiteLog(r.Context(), id, sid, r.URL.Query().Get("type"), lines)
}

func (s *Server) websiteRewrite(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	sid, err := siteID(r)
	if err != nil {
		return nil, err
	}
	text, err := s.app.WebsiteRewriteTemplate(r.Context(), id, sid, r.URL.Query().Get("name"))
	return map[string]string{"content": text}, err
}

func (s *Server) websitePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.SiteRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeWebsite(r.Context(), req)
}

func (s *Server) eoCachePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.EOCacheRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeEOCache(r.Context(), req)
}

func (s *Server) info(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return map[string]any{"version": s.version, "secretsKind": s.app.Secrets.Kind(), "mode": s.mode(), "database": s.app.Store.Where()}, nil
}

func (s *Server) listServers(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Store.ListServers()
}

func (s *Server) addServer(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.AddServerRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.AddServer(req)
}

func (s *Server) deleteServer(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.DeleteServer(id)
}

func (s *Server) testServer(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.TestConnection(r.Context(), id)
}

func (s *Server) discoverServer(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	if _, _, err := s.app.Discover(r.Context(), id, nil); err != nil {
		return nil, err
	}
	return s.app.Profile(id)
}

func (s *Server) serverProfile(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.Profile(id)
}

func (s *Server) presets(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return ai.Presets, nil
}

func (s *Server) getAISettings(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.AISettings()
}

func (s *Server) putAISettings(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		app.AISettings
		APIKey string `json:"apiKey"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveAISettings(req.AISettings, req.APIKey)
}

func (s *Server) testAI(_ http.ResponseWriter, r *http.Request) (any, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	text, err := s.app.TestAI(ctx)
	return map[string]string{"reply": text}, err
}

func (s *Server) visitSources(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.VisitSources()
}

func (s *Server) getBaizeSettings(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.BaizeSettings()
}

func (s *Server) putBaizeSettings(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		app.BaizeSettings
		Token string `json:"token"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveBaizeSettings(req.BaizeSettings, req.Token)
}

func (s *Server) deleteBaizeSettings(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return map[string]bool{"ok": true}, s.app.DeleteBaizeSettings()
}

func (s *Server) getBaizeStats(_ http.ResponseWriter, r *http.Request) (any, error) {
	days, err := strconv.Atoi(r.URL.Query().Get("days"))
	if err != nil {
		return nil, &app.UserError{Msg: "时间范围只能是 1、7 或 30 天"}
	}
	return s.app.BaizeStats(r.Context(), days)
}

// getVisits answers at once with the last visits report of a source
// (refreshing it in the background when old); wait=1 waits for a current
// one and refresh=1 counts again.
func (s *Server) getVisits(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	if q.Get("refresh") == "1" || q.Get("wait") == "1" {
		return s.app.Visits(r.Context(), q.Get("source"), q.Get("refresh") == "1")
	}
	return s.app.LatestVisits(r.Context(), q.Get("source"))
}

type termSize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

func (s *Server) openTerminal(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req termSize
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	return s.app.OpenTerminal(ctx, id, req.Cols, req.Rows)
}

func (s *Server) listTerminals(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Terminals(), nil
}

// terminalOutput streams what the terminal prints, as raw bytes: the
// recent backlog, then new output as it comes, until the shell ends.
// terminalOutput streams a terminal's output as server-sent events: each
// piece base64-encoded, with the offset after it as the event id so a page
// that loses the connection can pick up where it was (?from=offset);
// "reset" first when the stream does not start where the page asked, so it
// clears the screen before the replay; a comment line every few seconds
// so proxies do not close an idle stream; and "end" when the shell ended.
// X-Accel-Buffering stops Nginx (1Panel, 宝塔) from holding the output
// back until a buffer fills.
func (s *Server) terminalOutput(w http.ResponseWriter, r *http.Request) (any, error) {
	from := int64(-1)
	if v := r.URL.Query().Get("from"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			from = n
		}
	}
	rc := http.NewResponseController(w)
	started := false
	ended, err := s.app.TerminalOutput(r.Context(), r.PathValue("tid"), from, func(p []byte, next int64) error {
		var b bytes.Buffer
		if !started {
			started = true
			h := w.Header()
			h.Set("Content-Type", "text/event-stream")
			h.Set("Cache-Control", "no-cache, no-store, no-transform")
			h.Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)
			if next != from {
				b.WriteString("event: reset\ndata:\n\n")
			}
		}
		if len(p) > 0 {
			fmt.Fprintf(&b, "id: %d\ndata: %s\n\n", next, base64.StdEncoding.EncodeToString(p))
		} else if b.Len() == 0 {
			b.WriteString(": ping\n\n")
		}
		if _, err := w.Write(b.Bytes()); err != nil {
			return err
		}
		return rc.Flush()
	})
	if err != nil && !started {
		return nil, err
	}
	if ended && started {
		_, _ = io.WriteString(w, "event: end\ndata:\n\n")
		_ = rc.Flush()
	}
	return streamed{}, nil
}

func (s *Server) terminalInput(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Data string `json:"data"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.TerminalInput(r.PathValue("tid"), req.Data)
}

func (s *Server) resizeTerminal(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req termSize
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.ResizeTerminal(r.PathValue("tid"), req.Cols, req.Rows)
}

func (s *Server) closeTerminal(_ http.ResponseWriter, r *http.Request) (any, error) {
	return map[string]bool{"ok": true}, s.app.CloseTerminal(r.PathValue("tid"))
}

func (s *Server) blockedIPs(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.BlockedPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

type ipsRequest struct {
	Source string   `json:"source"`
	Zone   string   `json:"zone"`
	Days   int      `json:"days"`
	IPs    []string `json:"ips"`
}

// blockIPs proposes a checklist that blocks IPs; the page shows it to be
// confirmed and run like any other.
func (s *Server) blockIPs(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req ipsRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if req.Zone != "" {
		return s.app.ProposeBlockInZone(r.Context(), req.Source, req.Zone, req.IPs)
	}
	return s.app.ProposeBlock(r.Context(), req.Source, req.IPs)
}

func (s *Server) proposeRealIP(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.ProposeRealIP(r.Context(), id)
}

type cosTarget struct {
	Bucket string   `json:"bucket"`
	Region string   `json:"region"`
	Key    string   `json:"key"`
	Keys   []string `json:"keys"`
	From   string   `json:"from"`
	To     string   `json:"to"`
	// Link: how long it works, in seconds; download makes the browser save it.
	Expires  int  `json:"expires"`
	Download bool `json:"download"`
}

func (s *Server) cosBuckets(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.COSBucketsPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cosBucket(w http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	v, m, err := s.app.COSBucketPage(r.Context(), q.Get("bucket"), q.Get("region"), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cosUsage(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	return s.app.COSUsage(r.Context(), q.Get("bucket"), q.Get("region"))
}

func (s *Server) cosObjects(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	return s.app.COSObjects(r.Context(), q.Get("bucket"), q.Get("region"), q.Get("prefix"), q.Get("marker"))
}

// cosUpload streams one file, the request body, into the bucket.
func (s *Server) cosUpload(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	if r.ContentLength < 0 {
		return nil, &app.UserError{Msg: "上传要带文件大小"}
	}
	return s.app.COSUpload(r.Context(), q.Get("bucket"), q.Get("region"), q.Get("key"), r.Body, r.ContentLength,
		r.Header.Get("Content-Type"), q.Get("overwrite") == "1")
}

func (s *Server) cosFolder(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req cosTarget
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.COSMkdir(r.Context(), req.Bucket, req.Region, req.Key)
}

func (s *Server) cosDelete(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req cosTarget
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	n, err := s.app.COSDelete(r.Context(), req.Bucket, req.Region, req.Keys)
	return map[string]int{"deleted": n}, err
}

func (s *Server) cosRename(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req cosTarget
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.COSRename(r.Context(), req.Bucket, req.Region, req.From, req.To)
}

func (s *Server) cosLink(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req cosTarget
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.COSLink(req.Bucket, req.Region, req.Key, time.Duration(req.Expires)*time.Second, req.Download)
}

func (s *Server) cosPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.COSRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeCOS(r.Context(), req)
}

func (s *Server) dnsDomains(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.DNSDomainsPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) dnsRecords(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.DNSRecordsPage(r.Context(), r.URL.Query().Get("domain"), r.URL.Query().Get("provider"), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) dnsLines(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.DNSLines(r.Context(), r.URL.Query().Get("domain"), r.URL.Query().Get("provider"))
}

func (s *Server) dnsPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.DNSRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeDNS(r.Context(), req)
}

func (s *Server) unblockIPs(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req ipsRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeUnblock(r.Context(), req.Zone, req.IPs)
}

func (s *Server) judgeIPs(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req ipsRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	return s.app.JudgeIPs(ctx, req.Source, req.Days, req.IPs)
}

// getCertificates answers at once with the last overview (refreshing it in
// the background when old); wait=1 waits for a current one and refresh=1
// gathers a new one.
func (s *Server) getCertificates(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	if q.Get("refresh") == "1" || q.Get("wait") == "1" {
		return s.app.Certificates(r.Context(), q.Get("refresh") == "1")
	}
	return s.app.LatestCertificates(r.Context())
}

func (s *Server) tencentSSLCerts(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.SSLCertOptions(r.Context())
}

func (s *Server) getFreeCommand(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.FreeCommand()
}

func (s *Server) putFreeCommand(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.FreeCommandSettings
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveFreeCommand(req)
}

func (s *Server) getTencent(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Tencent(), nil
}

func (s *Server) putTencent(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		SecretID  string `json:"secretId"`
		SecretKey string `json:"secretKey"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveTencent(req.SecretID, req.SecretKey)
}

func (s *Server) deleteTencent(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.ClearTencent(), nil
}

func (s *Server) testTencent(_ http.ResponseWriter, r *http.Request) (any, error) {
	info, err := s.app.TestTencent(r.Context())
	return map[string]string{"info": info}, err
}

func (s *Server) tencentServers(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.TencentServers(r.Context(), r.URL.Query().Get("refresh") == "1")
}

func (s *Server) getAliyun(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Aliyun(), nil
}

func (s *Server) putAliyun(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		AccessKeyID     string `json:"accessKeyId"`
		AccessKeySecret string `json:"accessKeySecret"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveAliyun(req.AccessKeyID, req.AccessKeySecret)
}

func (s *Server) deleteAliyun(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.ClearAliyun(), nil
}

func (s *Server) testAliyun(_ http.ResponseWriter, r *http.Request) (any, error) {
	info, err := s.app.TestAliyun(r.Context())
	return map[string]string{"info": info}, err
}

func (s *Server) aliyunServers(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.AliyunServers(r.Context(), r.URL.Query().Get("refresh") == "1")
}

func (s *Server) getCloudflare(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Cloudflare(), nil
}

func (s *Server) putCloudflare(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Token string `json:"token"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveCloudflare(req.Token)
}

func (s *Server) deleteCloudflare(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.ClearCloudflare(), nil
}

func (s *Server) testCloudflare(_ http.ResponseWriter, r *http.Request) (any, error) {
	info, err := s.app.TestCloudflare(r.Context())
	return map[string]string{"info": info}, err
}

func (s *Server) cloudflareZones(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.CloudflareZones(r.Context(), r.URL.Query().Get("domain"))
}

func (s *Server) cloudflarePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.CloudflarePlanRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeCloudflare(r.Context(), req)
}

func (s *Server) cloudAudit(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.AuditCrossCloud(r.Context(), r.URL.Query().Get("domain"))
}

func (s *Server) cloudAuditPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.AuditPlanRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeCrossCloudAudit(r.Context(), req)
}

func (s *Server) siteMigratePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.SiteMigrationRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeSiteMigration(r.Context(), req)
}

func (s *Server) aliyunDetail(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.AliyunDetailPage(r.Context(), r.PathValue("region"), r.PathValue("instance"), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cloudAccount(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.CloudAccountPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) eoProtection(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.EOProtectionPage(r.Context(), r.URL.Query().Get("domain"), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) eoProtectionPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.EOProtectRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeEOProtect(r.Context(), req)
}

func (s *Server) cloudAlarms(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.CloudAlarmsPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cdnDomains(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.CDNPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cdnPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.CDNRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeCDN(r.Context(), req)
}

func (s *Server) freeCertPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Domain string `json:"domain"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeFreeCert(r.Context(), req.Domain)
}

func (s *Server) aliyunPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.CloudRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeAliyun(r.Context(), req)
}

func (s *Server) serverCloud(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	cs, err := s.app.ServerCloud(r.Context(), id)
	if err != nil {
		// Cloud details are extra information: an error must not break the
		// server page.
		return map[string]string{"error": err.Error()}, nil
	}
	return map[string]any{"instance": cs}, nil
}

func (s *Server) cloudDetail(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.CloudDetailPage(r.Context(), r.PathValue("region"), r.PathValue("instance"), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) cloudPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.CloudRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeCloud(r.Context(), req)
}

func (s *Server) updateStatus(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.UpdateStatus(), nil
}

func (s *Server) updateCheck(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.CheckUpdate(r.Context())
}

func (s *Server) updateSettings(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SetUpdateCheck(req.Enabled)
}

func (s *Server) updateApply(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.ApplyUpdate(r.Context())
}

// diagnosticsLink hands out a one-time link to the diagnostics bundle.
func (s *Server) diagnosticsLink(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.newDownload(download{diag: true})
}

func (s *Server) serverDatabases(w http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	v, m, err := s.app.DatabasesPage(r.Context(), id, pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) serverAppsPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req app.AppRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeServerApps(r.Context(), id, req)
}

func (s *Server) serverSecurityPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req app.SecurityRequest
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ProposeServerSecurity(r.Context(), id, req)
}

func (s *Server) eoSites(w http.ResponseWriter, r *http.Request) (any, error) {
	v, m, err := s.app.EOSitesPage(r.Context(), pageRead(r))
	return pageAnswer(w, v, m, err)
}

func (s *Server) notices(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Notices(), nil
}

func (s *Server) unreadNotices(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return map[string]int{"unread": s.app.UnreadNotices()}, nil
}

func (s *Server) saveNoticeSettings(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.NoticeSettings
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveNoticeSettings(req)
}

func (s *Server) saveWebhook(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		URL    string `json:"url"`
		Secret string `json:"secret"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveWebhook(req.URL, req.Secret)
}

func (s *Server) testWebhook(_ http.ResponseWriter, r *http.Request) (any, error) {
	if err := s.app.TestWebhook(r.Context()); err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, nil
}

func (s *Server) readNotices(_ http.ResponseWriter, _ *http.Request) (any, error) {
	s.app.MarkNoticesRead()
	return map[string]bool{"ok": true}, nil
}

// reportNow makes today's daily report (of yesterday) at once.
func (s *Server) reportNow(_ http.ResponseWriter, r *http.Request) (any, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	s.app.DailyReport(ctx)
	return s.app.Notices(), nil
}

func (s *Server) autoBlock(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.AutoBlock(), nil
}

func (s *Server) saveAutoBlock(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req app.AutoBlockSettings
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveAutoBlock(req)
}

// runAutoBlock applies the rule now instead of at the next refresh.
func (s *Server) runAutoBlock(_ http.ResponseWriter, r *http.Request) (any, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	note := s.app.RunAutoBlock(ctx)
	st := s.app.AutoBlock()
	st.LastNote = note
	return st, nil
}

// eoAnalytics answers with=cached from the last report, however old, when
// there is one; the page then asks again for a fresh one.
func (s *Server) eoAnalytics(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	hours, _ := strconv.Atoi(q.Get("hours"))
	if q.Get("cached") == "1" {
		if rep, ok := s.app.LatestEOAnalytics(q.Get("domain"), hours); ok {
			return rep, nil
		}
	}
	return s.app.EOAnalytics(r.Context(), q.Get("domain"), hours, q.Get("refresh") == "1")
}

func (s *Server) chat(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		ConversationID string `json:"conversationId"`
		Message        string `json:"message"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	return s.app.Chat(ctx, req.ConversationID, req.Message)
}

// streamed is returned by handlers that wrote their response as it went.
type streamed struct{}

// chatStream answers like chat, but as newline-delimited JSON events while
// the AI works: "start", then text, thinking, tool steps and so on (see
// ai.Event), and finally "done" with the whole reply.
func (s *Server) chatStream(w http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		ConversationID string `json:"conversationId"`
		Message        string `json:"message"`
		Page           string `json:"page"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	rc := http.NewResponseController(w)
	var mu sync.Mutex
	started := false
	send := func(v any) {
		mu.Lock()
		defer mu.Unlock()
		if !started {
			started = true
			w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)
		}
		data, _ := json.Marshal(v)
		_, _ = w.Write(append(data, '\n'))
		_ = rc.Flush()
	}
	reply, err := s.app.ChatStream(ctx, req.ConversationID, req.Message, req.Page, func(e app.ChatEvent) { send(e) })
	if err != nil && !started {
		return nil, err // nothing sent yet: an ordinary error response
	}
	if err != nil {
		reply.Error = "出错了：" + err.Error()
	}
	send(map[string]any{"type": "done", "reply": reply})
	return streamed{}, nil
}

func (s *Server) chatStop(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		ConversationID string `json:"conversationId"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return map[string]bool{"stopped": s.app.StopChat(req.ConversationID)}, nil
}

func (s *Server) conversations(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Conversations()
}

func (s *Server) conversation(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.Conversation(r.PathValue("id"))
}

func (s *Server) deleteConversation(_ http.ResponseWriter, r *http.Request) (any, error) {
	return map[string]bool{"ok": true}, s.app.DeleteConversation(r.PathValue("id"))
}

func (s *Server) plans(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Plans(100)
}

func (s *Server) plan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.Plan(id)
}

func (s *Server) executePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req struct {
		Steps []int `json:"steps"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.ExecutePlan(id, req.Steps)
}

func (s *Server) undoStep(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	idx, err := strconv.Atoi(r.PathValue("idx"))
	if err != nil {
		return nil, &app.UserError{Msg: "步骤编号不对"}
	}
	return s.app.UndoStep(r.Context(), id, idx)
}

func (s *Server) undoPlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.UndoPlan(r.Context(), id)
}

func (s *Server) deletePlan(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.app.DeletePlan(id)
}

func (s *Server) clearPlans(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Status string `json:"status"`
	}
	_ = decode(r, &req)
	n, err := s.app.ClearPlans(req.Status)
	return map[string]int{"deleted": n}, err
}

func (s *Server) execLogs(_ http.ResponseWriter, r *http.Request) (any, error) {
	server, _ := strconv.ParseInt(r.URL.Query().Get("server"), 10, 64)
	return s.app.ExecLogs(r.URL.Query().Get("changes") == "1", server)
}

func (s *Server) execEntry(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.ExecEntry(id)
}

func (s *Server) rollback(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.Rollback(r.Context(), id)
}

func (s *Server) getOnePanel(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.OnePanel(id)
}

func (s *Server) putOnePanel(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req struct {
		app.OnePanelSettings
		APIKey string `json:"apiKey"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveOnePanel(id, req.OnePanelSettings, req.APIKey)
}

func (s *Server) testOnePanel(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	info, err := s.app.TestOnePanel(r.Context(), id)
	return map[string]string{"info": info}, err
}

func (s *Server) getBT(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.BT(id)
}

func (s *Server) putBT(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req struct {
		app.BTSettings
		APIKey string `json:"apiKey"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SaveBT(id, req.BTSettings, req.APIKey)
}

func (s *Server) testBT(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	info, err := s.app.TestBT(r.Context(), id)
	return map[string]string{"info": info}, err
}

func (s *Server) audit(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Store.ListAudit(200)
}

func (s *Server) usage(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.Store.MonthCost()
}

// LaunchURL is the address that logs the browser in for this run.
func LaunchURL(port int, token string) string {
	return "http://127.0.0.1:" + strconv.Itoa(port) + "/auth?token=" + strings.TrimSpace(token)
}

// ---- Files ----

func (s *Server) listFiles(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.ListFiles(r.Context(), id, r.URL.Query().Get("path"))
}

func (s *Server) readFileText(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return s.app.ReadFileText(r.Context(), id, r.URL.Query().Get("path"))
}

func (s *Server) tailFile(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	lines, _ := strconv.Atoi(r.URL.Query().Get("lines"))
	return s.app.TailFile(r.Context(), id, r.URL.Query().Get("path"), lines)
}
func (s *Server) writeFileText(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Expect  string `json:"expect"`
		Force   bool   `json:"force"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.WriteFileText(r.Context(), id, req.Path, req.Content, req.Expect, req.Force)
}

// uploadFiles streams multipart files into ?dir=, replacing existing ones
// only with ?overwrite=1.
func (s *Server) uploadFiles(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	mr, err := r.MultipartReader()
	if err != nil {
		return nil, &app.UserError{Msg: "上传格式不对"}
	}
	var out []app.FileEntry
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, &app.UserError{Msg: "上传中断了：" + err.Error()}
		}
		if part.FileName() == "" {
			continue
		}
		e, err := s.app.UploadFile(r.Context(), id, r.URL.Query().Get("dir"), part.FileName(), part, r.URL.Query().Get("overwrite") == "1")
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, nil
}

func (s *Server) fileOp(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req app.FileOp
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.FileChange(r.Context(), id, req)
}

// downloadLink makes a one-time address for a download: a plain link (a
// download the browser saves) cannot carry the X-Miao header, so the
// address itself proves the page asked for it. It works once, for two
// minutes, and still needs the session cookie.
func (s *Server) downloadLink(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	var req struct {
		Path string `json:"path"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.newDownload(download{server: id, path: req.Path})
}

// newDownload hands out a one-time link, good for two minutes, and drops
// the expired ones.
func (s *Server) newDownload(d download) (any, error) {
	b := make([]byte, 18)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	tok := base64.RawURLEncoding.EncodeToString(b)
	s.dlMu.Lock()
	defer s.dlMu.Unlock()
	if s.dl == nil {
		s.dl = map[string]download{}
	}
	for k, old := range s.dl {
		if time.Now().After(old.expires) {
			delete(s.dl, k)
		}
	}
	d.expires = time.Now().Add(2 * time.Minute)
	s.dl[tok] = d
	return map[string]string{"url": "/dl/" + tok}, nil
}

func (s *Server) downloadFile(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	if !s.loggedIn(r) {
		http.Error(w, "下载链接已失效，请回到 Miao Panel 重新点下载。", http.StatusForbidden)
		return
	}
	s.dlMu.Lock()
	d, ok := s.dl[tok]
	delete(s.dl, tok)
	s.dlMu.Unlock()
	if !ok || time.Now().After(d.expires) {
		http.Error(w, "下载链接已失效，请回到 Miao Panel 重新点下载。", http.StatusForbidden)
		return
	}
	if d.diag {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", "attachment; filename=miaopanel-diagnostics-"+time.Now().Format("20060102-1504")+".zip")
		w.Header().Set("Cache-Control", "no-store")
		if err := s.app.Diagnostics(w); err != nil {
			log.Println("diagnostics:", err)
		}
		return
	}
	started := false
	err := s.app.DownloadFile(r.Context(), d.server, d.path, func(name string, size int64) {
		started = true
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(name))
		w.Header().Set("Cache-Control", "no-store")
		if size >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		}
		w.WriteHeader(http.StatusOK)
	}, w)
	if err != nil && !started {
		var ue *app.UserError
		if errors.As(err, &ue) {
			http.Error(w, ue.Msg, http.StatusBadRequest)
		} else {
			http.Error(w, "下载失败："+err.Error(), http.StatusBadGateway)
		}
	}
}

// ---- page data kept ready (app/pages.go) ----

// pageRead says how a page asks for its data: ?refresh=1 for the live
// answer, ?wait=1 for the copy being gathered, otherwise what is kept.
func pageRead(r *http.Request) app.PageRead {
	q := r.URL.Query()
	switch {
	case q.Get("refresh") == "1":
		return app.PageRefresh
	case q.Get("wait") == "1":
		return app.PageWait
	}
	return app.PageLatest
}

// pageAnswer sends a page's data, saying in headers when it was gathered
// and whether a newer copy is on its way.
func pageAnswer(w http.ResponseWriter, v any, m app.PageMeta, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	if !m.At.IsZero() {
		w.Header().Set("X-Miao-At", m.At.UTC().Format(time.RFC3339))
	}
	if m.Refreshing {
		w.Header().Set("X-Miao-Refreshing", "1")
	}
	return v, nil
}

// readOnlyPosts are requests that change nothing the pages show: asking,
// testing, planning (a checklist changes things only when it runs, and
// then says so itself), terminals, notices and settings of this kind.
var readOnlyPosts = []string{"/plan", "/migrate-plan", "/test", "/chat", "/terminal", "/notices", "/update/", "/diagnostics",
	"/link", "/judge", "/monitor/", "/conversations", "/discover", "/fetch", "/settings/ai", "/settings/free-command", "/preload"}

// marksChange makes a successful change through the API tell the pages to
// gather anew, so nobody sees what was there before their own change.
func (s *Server) marksChange(pattern string, h func(w http.ResponseWriter, r *http.Request) (any, error)) func(w http.ResponseWriter, r *http.Request) (any, error) {
	if strings.HasPrefix(pattern, "GET ") {
		return h
	}
	for _, p := range readOnlyPosts {
		if strings.Contains(pattern, p) && !strings.Contains(pattern, "/plans/") {
			return h
		}
	}
	return func(w http.ResponseWriter, r *http.Request) (any, error) {
		v, err := h(w, r)
		if err == nil {
			s.app.PagesChanged()
		}
		return v, err
	}
}

func (s *Server) preloadStatus(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return s.app.PreloadStatus(), nil
}

func (s *Server) setPreload(_ http.ResponseWriter, r *http.Request) (any, error) {
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	return s.app.SetPreload(r.Context(), req.Enabled)
}

func (s *Server) runPreload(_ http.ResponseWriter, r *http.Request) (any, error) {
	return s.app.RunPreload(r.Context()), nil
}
