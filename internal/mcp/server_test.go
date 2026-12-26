package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/secrets"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

func newTestServer(t *testing.T) (*Server, *app.App) {
	t.Helper()
	st, err := store.OpenMemory()
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	sec := secrets.OpenFile(t.TempDir())
	a := app.New(st, sec)
	a.Version = "v0.1.0-test"
	return New(a, a.Version), a
}

func runRPC(t *testing.T, srv *Server, lines ...string) []map[string]any {
	t.Helper()
	input := strings.Join(lines, "\n") + "\n"
	var out bytes.Buffer
	if err := srv.Serve(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Serve error: %v", err)
	}
	rawLines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(rawLines) == 1 && rawLines[0] == "" {
		return nil
	}
	res := make([]map[string]any, 0, len(rawLines))
	for _, line := range rawLines {
		var msg map[string]any
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			t.Fatalf("invalid JSON response line %q: %v", line, err)
		}
		res = append(res, msg)
	}
	return res
}

func extractToolJSON(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	if resp["error"] != nil {
		t.Fatalf("unexpected RPC error: %+v", resp["error"])
	}
	result, ok := resp["result"].(map[string]any)
	if !ok {
		t.Fatalf("missing result object: %+v", resp)
	}
	if isErr, _ := result["isError"].(bool); isErr {
		t.Fatalf("unexpected tool isError: %+v", result)
	}
	content, ok := result["content"].([]any)
	if !ok || len(content) == 0 {
		t.Fatalf("missing tool content: %+v", result)
	}
	first, _ := content[0].(map[string]any)
	text, _ := first["text"].(string)
	var data map[string]any
	if err := json.Unmarshal([]byte(text), &data); err != nil {
		t.Fatalf("unmarshal tool JSON text %q: %v", text, err)
	}
	return data
}

func TestHandshakeToolsListAndNotifications(t *testing.T) {
	srv, _ := newTestServer(t)
	resps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"claude","version":"1.0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
	)
	if len(resps) != 3 {
		t.Fatalf("expected 3 responses (notification must be silent), got %d: %+v", len(resps), resps)
	}
	initRes, _ := resps[0]["result"].(map[string]any)
	if initRes["protocolVersion"] != "2024-11-05" {
		t.Fatalf("unexpected protocolVersion: %+v", initRes)
	}
	info, _ := initRes["serverInfo"].(map[string]any)
	if info["name"] != "miaopanel" || info["version"] != "v0.1.0-test" {
		t.Fatalf("unexpected serverInfo: %+v", info)
	}

	listRes, _ := resps[2]["result"].(map[string]any)
	tools, _ := listRes["tools"].([]any)
	if len(tools) != 11 {
		t.Fatalf("expected 11 read-only tools, got %d", len(tools))
	}
	wantNames := map[string]bool{
		"list_servers":              true,
		"get_overview_status":       true,
		"list_websites":             true,
		"list_certificates":         true,
		"get_recent_alerts":         true,
		"query_baize_summary":       true,
		"list_cloudflare_zones":     true,
		"inspect_cloudflare_dns":    true,
		"list_cloudflare_waf_rules": true,
		"audit_cross_cloud_posture": true,
		"preview_site_migration":    true,
	}
	for _, raw := range tools {
		tool, _ := raw.(map[string]any)
		name, _ := tool["name"].(string)
		if !wantNames[name] {
			t.Fatalf("unexpected tool exposed: %s", name)
		}
		delete(wantNames, name)
		ann, _ := tool["annotations"].(map[string]any)
		if ann["readOnlyHint"] != true || ann["destructiveHint"] != false {
			t.Fatalf("tool %s missing strict read-only annotations: %+v", name, ann)
		}
	}
	if len(wantNames) != 0 {
		t.Fatalf("missing tools: %+v", wantNames)
	}
}

func TestReadOnlyDiagnosticToolsAndSecretIsolation(t *testing.T) {
	srv, a := newTestServer(t)

	// 1. Seed a server with secret password, profile and fresh metrics sample.
	const sshSecret = "ssh-top-secret-password-999"
	sv, err := a.AddServer(app.AddServerRequest{
		Name:     "主力生产机",
		Host:     "203.0.113.10",
		Port:     22,
		Username: "root",
		AuthKind: "password",
		Password: sshSecret,
	})
	if err != nil {
		t.Fatalf("add server: %v", err)
	}
	profileRaw := strings.Join([]string{
		"== system ==",
		"os: Ubuntu 24.04 LTS",
		"kernel: 6.8.0",
		"cpu_cores: 4",
		"loadavg: 0.80 0.60 0.40",
		"-- memory",
		"Mem: 4096 2048 1024 0 1024 2048",
		"Swap: 0 0 0",
		"-- disk",
		"/dev/vda1 ext4 80G 72G 8G 90% /",
		"== web ==",
		"nginx: nginx version: nginx/1.24.0",
		"server_name blog.example.com status.example.com;",
	}, "\n")
	if err := a.Store.SaveProfile(sv.ID, profileRaw, "linux"); err != nil {
		t.Fatalf("save profile: %v", err)
	}
	if err := a.Store.AddServerSample(store.ServerSample{
		ServerID: sv.ID,
		At:       time.Now().UTC().Format(time.RFC3339),
		OK:       true,
		CPU:      23.4,
		Mem:      51.2,
		Disk:     90.0,
	}); err != nil {
		t.Fatalf("add sample: %v", err)
	}

	// 2. Seed an open monitoring incident.
	if _, _, err := a.Store.OpenIncident("site", "https://blog.example.com", "blog.example.com", "HTTP 502"); err != nil {
		t.Fatalf("open incident: %v", err)
	}

	// 3. Seed Baize connection against a local test HTTP server.
	const baizeSecret = "baize-readonly-secret-token-777"
	const siteID = "site-1234567890abcdef"
	baizeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+baizeSecret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"totals":{"pv":1280,"uv":430,"sessions":510,"bounceRate":0.32,"averageDuration":94.5},"coverage":1.0,"rangeStatus":"complete","uvStatus":"exact","watermark":null,"pages":[{"path":"/","pv":800,"uv":300}],"sources":[{"channel":"search","pv":620}]}`))
	}))
	defer baizeSrv.Close()
	if _, err := a.SaveBaizeSettings(app.BaizeSettings{BaseURL: baizeSrv.URL, SiteID: siteID, Name: "主站统计"}, baizeSecret); err != nil {
		t.Fatalf("save baize: %v", err)
	}

	// 4. Execute overview first (populates cert cache synchronously without background races), then seed a Rich cert snapshot for filtering test.
	resps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"list_servers","arguments":{"include_profile":true}}}`,
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"get_overview_status","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"list_websites","arguments":{"cached_only":true}}}`,
		`{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"get_recent_alerts","arguments":{"limit":10,"only_open_incidents":true}}}`,
		`{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"query_baize_summary","arguments":{"days":7}}}`,
	)
	if len(resps) != 5 {
		t.Fatalf("expected 5 responses, got %d", len(resps))
	}

	rawDump, _ := json.Marshal(resps)
	if strings.Contains(string(rawDump), sshSecret) || strings.Contains(string(rawDump), baizeSecret) {
		t.Fatal("MCP output leaked secret credentials!")
	}

	serversData := extractToolJSON(t, resps[0])
	if serversData["count"] != float64(1) {
		t.Fatalf("expected 1 server, got %+v", serversData)
	}
	serverList, _ := serversData["servers"].([]any)
	firstServer, _ := serverList[0].(map[string]any)
	if firstServer["name"] != "主力生产机" || firstServer["cpuPct"] != float64(23) || firstServer["diskPct"] != float64(90) {
		t.Fatalf("unexpected server metrics: %+v", firstServer)
	}
	if firstServer["profile"] == nil {
		t.Fatalf("expected parsed profile summary when include_profile=true: %+v", firstServer)
	}

	overviewData := extractToolJSON(t, resps[1])
	todoList, _ := overviewData["todo"].([]any)
	if len(todoList) == 0 {
		t.Fatalf("expected open site incident in overview todo: %+v", overviewData)
	}

	websitesData := extractToolJSON(t, resps[2])
	discovered, _ := websitesData["discovered"].([]any)
	if len(discovered) != 1 {
		t.Fatalf("expected 1 discovered website group, got %+v", websitesData)
	}

	alertsData := extractToolJSON(t, resps[3])
	if alertsData["openIncidents"] != float64(1) {
		t.Fatalf("expected 1 open incident, got %+v", alertsData)
	}

	baizeData := extractToolJSON(t, resps[4])
	if baizeData["configured"] != true {
		t.Fatalf("expected configured=true, got %+v", baizeData)
	}
	report, _ := baizeData["report"].(map[string]any)
	if report["pv"] != float64(1280) {
		t.Fatalf("expected Baize PV=1280, got %+v", report)
	}

	// 5. Test list_certificates attention filtering from stored cert_overview snapshot.
	daysSoon := 5
	daysFine := 60
	certEntries := []app.CertEntry{
		{Domain: "expiring.example.com", DaysLeft: &daysSoon, Level: "crit", Status: "5 天后过期"},
		{Domain: "healthy.example.com", DaysLeft: &daysFine, Level: "ok", Status: "还有 60 天"},
	}
	certSnap := app.CertOverview{
		CheckedAt: time.Now().UTC().Format(time.RFC3339),
		Entries:   certEntries,
	}
	certBytes, _ := json.Marshal(certSnap)
	if err := a.Store.SetSetting("cert_overview", string(certBytes)); err != nil {
		t.Fatalf("seed cert_overview: %v", err)
	}
	certResps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"list_certificates","arguments":{"only_attention":true}}}`,
		`{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"list_certificates","arguments":{"only_attention":false}}}`,
	)
	attCerts := extractToolJSON(t, certResps[0])
	allCerts := extractToolJSON(t, certResps[1])
	if attCerts["count"] != float64(1) || allCerts["count"] != float64(2) {
		t.Fatalf("certificate attention filtering mismatch: attention=%+v all=%+v", attCerts, allCerts)
	}
}

func TestCloudflareAndCrossCloudAuditMCPTools(t *testing.T) {
	srv, a := newTestServer(t)

	// 1. Unconfigured Cloudflare tools return configured=false gracefully without error.
	unconfResps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"list_cloudflare_zones","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"inspect_cloudflare_dns","arguments":{"domain":"example.com"}}}`,
		`{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"list_cloudflare_waf_rules","arguments":{}}}`,
	)
	for i, resp := range unconfResps {
		data := extractToolJSON(t, resp)
		if data["configured"] != false {
			t.Fatalf("unconfigured response %d expected configured=false, got %+v", i, data)
		}
	}

	// Missing required domain argument in inspect_cloudflare_dns returns errInvalidParams.
	badResps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{"name":"inspect_cloudflare_dns","arguments":{}}}`,
	)
	if errObj, _ := badResps[0]["error"].(map[string]any); errObj == nil || errObj["code"] != float64(errInvalidParams) {
		t.Fatalf("expected invalid params for missing domain, got %+v", badResps[0])
	}

	// 2. Seed Cloudflare fake with flexible SSL + origin redirect + grey-cloud IP leak + WAF rule.
	cf := cftest.Start(t)
	a.CloudflareEndpoint = cf.URL
	const cfSecretToken = "cf_mcp_top_secret_token_9876543210abcdef"
	cf.Lock()
	cf.ExpectedToken = cfSecretToken
	cf.Zones[0].SSL = "flexible"
	cf.Unlock()
	cf.SeedRecord(cftest.DefaultZoneID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "direct", Content: "81.68.79.253", Proxied: false, TTL: 300,
	})
	cf.SeedAccessRule(cftest.DefaultZoneID, "block", "ip", "198.51.100.42", "Miao Panel 封禁")

	if _, err := a.SaveCloudflare(cfSecretToken); err != nil {
		t.Fatalf("SaveCloudflare: %v", err)
	}

	sv, err := a.AddServer(app.AddServerRequest{
		Name: "源站机器", Host: "81.68.79.253", Port: 22, Username: "root", AuthKind: "password", Password: "pw",
	})
	if err != nil {
		t.Fatalf("AddServer: %v", err)
	}
	if err := a.Store.SaveProfile(sv.ID, "== system ==\nos: Ubuntu 24.04\n== web ==\nnginx: nginx/1.24.0\nserver_name blog.example.com;\nreturn 301 https://$host$request_uri;\n", "linux"); err != nil {
		t.Fatalf("SaveProfile: %v", err)
	}

	resps := runRPC(t, srv,
		`{"jsonrpc":"2.0","id":40,"method":"tools/call","params":{"name":"list_cloudflare_zones","arguments":{"domain":"example.com"}}}`,
		`{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"inspect_cloudflare_dns","arguments":{"domain":"example.com"}}}`,
		`{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"inspect_cloudflare_dns","arguments":{"domain":"example.com","only_unproxied":true}}}`,
		`{"jsonrpc":"2.0","id":43,"method":"tools/call","params":{"name":"list_cloudflare_waf_rules","arguments":{"mode":"block"}}}`,
		`{"jsonrpc":"2.0","id":44,"method":"tools/call","params":{"name":"audit_cross_cloud_posture","arguments":{"only_problems":true}}}`,
	)
	if len(resps) != 5 {
		t.Fatalf("expected 5 responses, got %d", len(resps))
	}

	rawDump, _ := json.Marshal(resps)
	if strings.Contains(string(rawDump), cfSecretToken) {
		t.Fatal("MCP output leaked Cloudflare Bearer token!")
	}

	zonesData := extractToolJSON(t, resps[0])
	if zonesData["configured"] != true || zonesData["count"] != float64(1) {
		t.Fatalf("unexpected list_cloudflare_zones: %+v", zonesData)
	}

	allDNS := extractToolJSON(t, resps[1])
	unproxiedDNS := extractToolJSON(t, resps[2])
	if allDNS["count"] != float64(2) || unproxiedDNS["count"] != float64(1) {
		t.Fatalf("unexpected inspect_cloudflare_dns counts: all=%+v unproxied=%+v", allDNS, unproxiedDNS)
	}
	unproxRecs, _ := unproxiedDNS["records"].([]any)
	firstRec, _ := unproxRecs[0].(map[string]any)
	if firstRec["serverId"] != float64(sv.ID) || firstRec["proxied"] != false {
		t.Fatalf("expected matched origin serverId=%d on unproxied record, got %+v", sv.ID, firstRec)
	}

	wafData := extractToolJSON(t, resps[3])
	if wafData["count"] != float64(1) {
		t.Fatalf("unexpected list_cloudflare_waf_rules: %+v", wafData)
	}

	auditData := extractToolJSON(t, resps[4])
	summary, _ := auditData["summary"].(map[string]any)
	if summary["crit"] == float64(0) || summary["warn"] == float64(0) {
		t.Fatalf("expected both crit (redirect loop) and warn (IP leak / realip) findings, got %+v", auditData)
	}
}

func TestProtocolErrorsAndContentLengthFraming(t *testing.T) {
	srv, _ := newTestServer(t)
	resps := runRPC(t, srv,
		`{not-valid-json`,
		`{"jsonrpc":"1.0","id":1,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":2,"method":"unknown/method"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"delete_everything"}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_servers","arguments":{"unknown_field":true}}}`,
	)
	if len(resps) != 5 {
		t.Fatalf("expected 5 error responses, got %d", len(resps))
	}
	wantCodes := []float64{errParse, errInvalidRequest, errMethodNotFound, errInvalidParams, errInvalidParams}
	for i, code := range wantCodes {
		errObj, _ := resps[i]["error"].(map[string]any)
		if errObj == nil || errObj["code"] != code {
			t.Fatalf("response %d expected error code %v, got %+v", i, code, resps[i])
		}
	}

	// Verify Content-Length framing compatibility as well.
	body := `{"jsonrpc":"2.0","id":99,"method":"ping"}`
	framed := fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(body), body)
	var out bytes.Buffer
	if err := srv.Serve(context.Background(), strings.NewReader(framed), &out); err != nil {
		t.Fatalf("Content-Length Serve failed: %v", err)
	}
	var pingResp map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &pingResp); err != nil || pingResp["id"] != float64(99) {
		t.Fatalf("unexpected Content-Length ping response: %s (%v)", out.String(), err)
	}
}

func TestPreviewSiteMigrationMCPToolIsStrictlyReadOnly(t *testing.T) {
	srv, a := newTestServer(t)
	cf := cftest.Start(t)
	a.CloudflareEndpoint = cf.URL
	if _, err := a.SaveCloudflare(cftest.Token); err != nil {
		t.Fatalf("SaveCloudflare: %v", err)
	}

	srcSv, err := a.AddServer(app.AddServerRequest{
		Name: "宝塔源站", Host: "203.0.113.10", Port: 22, Username: "root", AuthKind: "password", Password: "pw",
	})
	if err != nil {
		t.Fatalf("AddServer src: %v", err)
	}
	if err := a.Store.SaveProfile(srcSv.ID, "== system ==\nos: Debian 12\n== db ==\npid=1201 rss_mb=420 mysqld\n== web ==\nserver_name blog.example.com;\n", "bt"); err != nil {
		t.Fatalf("SaveProfile src: %v", err)
	}
	dstSv, err := a.AddServer(app.AddServerRequest{
		Name: "目标 1Panel", Host: "198.51.100.88", Port: 22, Username: "root", AuthKind: "password", Password: "pw",
	})
	if err != nil {
		t.Fatalf("AddServer dst: %v", err)
	}
	if err := a.Store.SaveProfile(dstSv.ID, "== system ==\nos: Ubuntu 24.04\n-- disk\n/dev/vda1 ext4 80G 20G 60G 25% /\n", "1panel"); err != nil {
		t.Fatalf("SaveProfile dst: %v", err)
	}

	resps := runRPC(t, srv,
		fmt.Sprintf(`{"jsonrpc":"2.0","id":60,"method":"tools/call","params":{"name":"preview_site_migration","arguments":{"source_server_id":%d,"target_server_id":%d,"domain":"blog.example.com","target_type":"proxy","target_proxy":"http://127.0.0.1:8090"}}}`, srcSv.ID, dstSv.ID),
		`{"jsonrpc":"2.0","id":61,"method":"tools/call","params":{"name":"preview_site_migration","arguments":{"source_server_id":0,"target_server_id":1,"domain":"blog.example.com"}}}`,
	)
	if len(resps) != 2 {
		t.Fatalf("expected 2 responses, got %d", len(resps))
	}

	data := extractToolJSON(t, resps[0])
	if data["domain"] != "blog.example.com" {
		t.Fatalf("unexpected domain: %+v", data)
	}
	cutover, _ := data["cutover"].(map[string]any)
	if cutover["provider"] != "cloudflare" || cutover["targetOrigin"] != "198.51.100.88" {
		t.Fatalf("expected cloudflare cutover to 198.51.100.88, got %+v", cutover)
	}
	steps, _ := data["proposedSteps"].([]any)
	if len(steps) < 2 {
		t.Fatalf("expected staged migration steps (site.create + cf.dns.record.set), got %+v", steps)
	}
	// Strictly read-only: zero plans stored in database!
	plans, err := a.Plans(20)
	if err != nil || len(plans) != 0 {
		t.Fatalf("MCP preview_site_migration must not store plans, got %d (%v)", len(plans), err)
	}

	if errObj, _ := resps[1]["error"].(map[string]any); errObj == nil || errObj["code"] != float64(errInvalidParams) {
		t.Fatalf("expected invalid params when source_server_id=0, got %+v", resps[1])
	}
}
