package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/actions"
	"github.com/bocmiao/CloudConsoleWithAI/internal/certs"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
	"github.com/bocmiao/CloudConsoleWithAI/internal/onepanel/onepaneltest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx/sshtest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
	"github.com/bocmiao/CloudConsoleWithAI/internal/tencent/tencenttest"
)

func cfApp(t *testing.T) (*App, *cftest.Fake) {
	t.Helper()
	a := newApp(t)
	f := cftest.Start(t)
	a.CloudflareEndpoint = f.URL
	a.PollInterval = 10 * time.Millisecond
	if _, err := a.SaveCloudflare(cftest.Token); err != nil {
		t.Fatalf("SaveCloudflare: %v", err)
	}
	return a, f
}

// panelServerAtIP creates a 1Panel server whose public Host is publicIP while
// routing SSH connections to a local sshtest server.
func panelServerAtIP(t *testing.T, a *App, publicIP string) (store.Server, *onepaneltest.Fake) {
	t.Helper()
	pf := onepaneltest.New()
	web := httptest.NewServer(pf)
	t.Cleanup(web.Close)
	srv := sshtest.Start(t, "root", "pw")
	origDial := a.Dial
	a.Dial = func(ctx context.Context, target sshx.Target) (*sshx.Client, error) {
		if target.Host == publicIP {
			target.Host = srv.Host
			target.Port = srv.Port
		}
		return origDial(ctx, target)
	}
	sv, err := a.AddServer(AddServerRequest{
		Name:     "origin-" + publicIP,
		Host:     publicIP,
		Port:     22,
		Username: "root",
		AuthKind: "password",
		Password: "pw",
	})
	if err != nil {
		t.Fatalf("AddServer(%s): %v", publicIP, err)
	}
	if err := a.Store.SaveProfile(sv.ID, "", "1panel"); err != nil {
		t.Fatal(err)
	}
	_, portStr, _ := net.SplitHostPort(web.Listener.Addr().String())
	portNum, _ := strconv.Atoi(portStr)
	if _, err := a.SaveOnePanel(sv.ID, OnePanelSettings{Port: portNum}, "key"); err != nil {
		t.Fatal(err)
	}
	sv, _ = a.Store.GetServer(sv.ID)
	return sv, pf
}

func findingCodes(rep CrossCloudAuditReport) []string {
	var codes []string
	for _, fd := range rep.Findings {
		codes = append(codes, fd.Code)
	}
	return codes
}

func assertRemediationsResolvable(t *testing.T, a *App, rep CrossCloudAuditReport) {
	t.Helper()
	for _, fd := range rep.Findings {
		for _, rem := range fd.Remediations {
			adapter := noServer
			if rem.ServerID > 0 {
				if sv, err := a.Store.GetServer(rem.ServerID); err == nil && sv.Adapter != "" {
					adapter = sv.Adapter
				}
			}
			// nginx.realip and eo.clientip.header have hidden "header" param filled by fillRealIP.
			step := core.Step{Capability: rem.Capability, Summary: rem.Summary, Params: rem.Params}
			steps := []core.Step{step}
			a.fillRealIP(steps)
			if _, err := actions.Resolve(steps[0].Capability, steps[0].Params, adapter); err != nil {
				t.Errorf("finding %s remediation %s (adapter=%s params=%v) failed Resolve: %v",
					fd.Code, rem.Capability, adapter, steps[0].Params, err)
			}
		}
	}
}

func TestAuditCrossCloudDetectsAllSevenHazards(t *testing.T) {
	a, cf := cfApp(t)
	tf := tencenttest.Start(t)
	a.TencentEndpoint = tf.Endpoint
	if _, err := a.SaveTencent(tencenttest.SecretID, tencenttest.SecretKey); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// Origin server at 81.68.79.253 (matches Tencent Lighthouse lhins-abc12345!).
	sv, pf := panelServerAtIP(t, a, "81.68.79.253")

	// Site 1: blog.example.com on 1Panel with valid cert AND HTTPToHTTPS enabled!
	pf.AddSite("blog.example.com", "proxy", "http://127.0.0.1:8090")
	pf.AddSSL("blog.example.com", []string{"blog.example.com"}, 60)
	on := true
	httpsPlan, err := a.ProposeWebsite(ctx, SiteRequest{
		ServerID: sv.ID, Site: "blog.example.com", Op: "https",
		Enabled: &on, Cert: "blog.example.com", HTTPMode: "HTTPToHTTPS",
	})
	if err != nil {
		t.Fatalf("ProposeWebsite HTTPS: %v", err)
	}
	if _, err := a.ExecutePlan(httpsPlan.ID, []int{0}); err != nil {
		t.Fatal(err)
	}
	if done := waitPlan(t, a, httpsPlan.ID); done.Status != core.PlanDone {
		t.Fatalf("enable 1Panel HTTPToHTTPS failed: %+v", done)
	}
	_ = a.Store.SaveProfile(sv.ID, "", "1panel") // runPlan re-discovers the local test machine

	// Site 2: shop.example.com on 1Panel WITHOUT HTTPS (plain HTTP).
	pf.AddSite("shop.example.com", "static", "")

	// Configure Zone 1 (example.com) as "flexible" with:
	// - blog.example.com (proxied -> 81.68.79.253, 1Panel HTTPToHTTPS -> CF_FLEXIBLE_REDIRECT_LOOP!)
	// - shop.example.com (proxied -> 81.68.79.253, no redirect -> CF_FLEXIBLE_FAKE_HTTPS!)
	// - dev.example.com  (grey-cloud unproxied -> 81.68.79.253 -> DNS_ORIGIN_IP_LEAK!)
	cf.Lock()
	cf.Zones[0].SSL = "flexible"
	cf.Unlock()
	cf.SeedRecord(cftest.DefaultZoneID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "shop", Content: "81.68.79.253", Proxied: true,
	})
	cf.SeedRecord(cftest.DefaultZoneID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "dev", Content: "81.68.79.253", Proxied: false, TTL: 300,
	})

	// Zone 2 (strict.io): SSL "strict", proxied app.strict.io -> 81.68.79.253:
	// 1Panel site app.strict.io has expired cert (-5 days) -> CF_STRICT_ORIGIN_CERT_INVALID (Error 526),
	// AND Tencent Lighthouse lhins-abc12345 firewall only opens TCP 22 & 80 (NOT 443!) -> ORIGIN_PORT_BLOCKED_BY_CLOUD_FW (Error 522)!
	zStrict := cf.AddZone("strict.io", "active", "strict")
	cf.SeedRecord(zStrict.Zone.ID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "app", Content: "81.68.79.253", Proxied: true,
	})
	pf.AddSite("app.strict.io", "static", "")
	pf.AddSSL("app.strict.io", []string{"app.strict.io"}, -5)
	strictHTTPSPlan, err := a.ProposeWebsite(ctx, SiteRequest{
		ServerID: sv.ID, Site: "app.strict.io", Op: "https",
		Enabled: &on, Cert: "app.strict.io", HTTPMode: "HTTPAlso",
	})
	if err != nil {
		t.Fatalf("ProposeWebsite strict.io: %v", err)
	}
	if _, err := a.ExecutePlan(strictHTTPSPlan.ID, []int{0}); err != nil {
		t.Fatal(err)
	}
	if done := waitPlan(t, a, strictHTTPSPlan.ID); done.Status != core.PlanDone {
		t.Fatalf("enable strict.io HTTPS failed: %+v", done)
	}
	_ = a.Store.SaveProfile(sv.ID, "", "1panel") // keep 1panel adapter after runPlan re-discovery

	// Zone 3 (plain.io): SSL "off" with proxied www.plain.io -> CF_SSL_OFF!
	zOff := cf.AddZone("plain.io", "active", "off")
	cf.SeedRecord(zOff.Zone.ID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "www", Content: "81.68.79.253", Proxied: true,
	})

	// Run full cross-cloud audit!
	rep, err := a.AuditCrossCloud(ctx, "")
	if err != nil {
		t.Fatalf("AuditCrossCloud failed: %v", err)
	}
	codes := findingCodes(rep)
	wantCodes := []string{
		AuditCFFlexibleRedirectLoop,
		AuditCFFlexibleFakeHTTPS,
		AuditCFStrictOriginCertBad,
		AuditCFSSLOff,
		AuditDNSOriginIPLeak,
		AuditRealIPMissingOrSpoof,
		AuditOriginPortBlockedByFW,
	}
	for _, want := range wantCodes {
		if !slices.Contains(codes, want) {
			t.Errorf("AuditCrossCloud missed %s; got findings: %+v", want, rep.Findings)
		}
	}

	// Verify crit findings sort before warn findings!
	seenWarn := false
	for _, fd := range rep.Findings {
		if fd.Severity == "warn" {
			seenWarn = true
		}
		if fd.Severity == "crit" && seenWarn {
			t.Fatalf("severity sort violated: crit %s appeared after warn", fd.Code)
		}
	}

	// Every remediation suggested by the audit engine must pass actions.Resolve!
	assertRemediationsResolvable(t, a, rep)

	// Also verify spoofable set_real_ip_from 0.0.0.0/0 detection on Linux profile!
	spoofProfile := "== system ==\nos: Ubuntu 24.04\n== web ==\nnginx: nginx/1.24.0\nset_real_ip_from 0.0.0.0/0;\nreal_ip_header CF-Connecting-IP;\n"
	if err := a.Store.SaveProfile(sv.ID, spoofProfile, "1panel"); err != nil {
		t.Fatal(err)
	}
	repSpoof, err := a.AuditCrossCloud(ctx, "example.com")
	if err != nil {
		t.Fatal(err)
	}
	foundSpoof := false
	for _, fd := range repSpoof.Findings {
		if fd.Code == AuditRealIPMissingOrSpoof && fd.Evidence["mode"] == "spoofable" {
			foundSpoof = true
		}
		if fd.Zone == "strict.io" || fd.Zone == "plain.io" {
			t.Fatalf("domainFilter=example.com leaked unrelated zone finding: %+v", fd)
		}
	}
	if !foundSpoof {
		t.Fatalf("expected spoofable Real-IP finding, got: %+v", repSpoof.Findings)
	}
}

func TestCloudflareAppSettingsUnifiedDNSCertsBlockedDiagnosticsAndAITools(t *testing.T) {
	a, f := cfApp(t)
	ctx := context.Background()

	// 1. Settings & Token masking + Account token test.
	st := a.Cloudflare()
	if !st.Configured || strings.Contains(st.Token, "0123456789abcdef") || !strings.Contains(st.Token, "******") {
		t.Fatalf("Cloudflare settings must mask token: %+v", st)
	}
	f.Lock()
	f.AccountOnlyToken = true
	f.Unlock()
	info, err := a.TestCloudflare(ctx)
	if err != nil || !strings.Contains(info, "账号 Token") || !strings.Contains(info, "1 个") {
		t.Fatalf("TestCloudflare account token = %q, err=%v", info, err)
	}

	// 2. Unified DNSDomains, DNSRecords, DNSLines & ProposeDNS (provider=cloudflare).
	domains, err := a.DNSDomains(ctx)
	if err != nil || len(domains.Domains) != 1 || domains.Domains[0].Provider != "cloudflare" || domains.Domains[0].Cloudflare == nil {
		t.Fatalf("DNSDomains = %+v, err=%v", domains, err)
	}
	lines, err := a.DNSLines(ctx, "example.com", "cloudflare")
	if err != nil || !slices.Equal(lines, []string{"默认"}) {
		t.Fatalf("DNSLines = %v, err=%v", lines, err)
	}
	proxiedOn := true
	planAdd, err := a.ProposeDNS(ctx, DNSRequest{
		Provider: "cloudflare",
		Domain:   "example.com",
		Op:       "add",
		Sub:      "docs",
		Type:     "A",
		Value:    "203.0.113.88",
		Proxied:  &proxiedOn,
	})
	if err != nil || planAdd.StepList[0].Capability != "cf.dns.record.add" {
		t.Fatalf("ProposeDNS add = %+v, err=%v", planAdd, err)
	}
	if _, err := a.ExecutePlan(planAdd.ID, []int{0}); err != nil {
		t.Fatal(err)
	}
	doneAdd := waitPlan(t, a, planAdd.ID)
	if doneAdd.Status != core.PlanDone {
		t.Fatalf("ExecutePlan cf.dns.record.add: %+v", doneAdd)
	}
	recs, err := a.DNSRecords(ctx, "example.com", "cloudflare")
	if err != nil || len(recs.Records) != 2 {
		t.Fatalf("DNSRecords = %+v, err=%v", recs, err)
	}

	// Undo plan restores state cleanly and logs under ServerName="Cloudflare".
	execEntry, err := a.Store.GetExec(doneAdd.StepList[0].LogID)
	if err != nil || execEntry.ServerName != "Cloudflare" {
		t.Fatalf("expected ServerName=Cloudflare in ExecLog, got %+v (err=%v)", execEntry, err)
	}
	if _, err := a.UndoPlan(ctx, doneAdd.ID); err != nil {
		t.Fatalf("UndoPlan failed: %v", err)
	}
	recsAfterUndo, _ := a.DNSRecords(ctx, "example.com", "cloudflare")
	if len(recsAfterUndo.Records) != 1 {
		t.Fatalf("expected 1 record after UndoPlan, got %+v", recsAfterUndo.Records)
	}

	// 3. Unified Certificates (Source="cloudflare") & Blocked IPs.
	origProbe := probeCert
	probeCert = func(_ context.Context, host string) (certs.Info, error) {
		return certs.Info{Valid: true, Names: []string{host}, Issuer: "Cloudflare Inc ECC CA-3", NotAfter: time.Now().Add(60 * 24 * time.Hour)}, nil
	}
	t.Cleanup(func() { probeCert = origProbe })

	certOv, err := a.Certificates(ctx, true)
	if err != nil {
		t.Fatalf("Certificates: %v", err)
	}
	foundCFCert := false
	for _, e := range certOv.Entries {
		if e.Source == "cloudflare" && e.Domain == "example.com" && e.AutoRenew {
			foundCFCert = true
		}
	}
	if !foundCFCert {
		t.Fatalf("expected Cloudflare Universal SSL entry in Certificates: %+v", certOv.Entries)
	}

	f.SeedAccessRule(cftest.DefaultZoneID, "block", "ip", "198.51.100.77", actions.CFBlockNote)
	blocked, err := a.Blocked(ctx)
	if err != nil || len(blocked) != 1 || !slices.Equal(blocked[0].IPs, []string{"198.51.100.77"}) {
		t.Fatalf("Blocked = %+v, err=%v", blocked, err)
	}

	// 4. AI screenBlocks screens private IPs on cf.ip.block without needing Tencent Cloud.
	rawPlan, _ := json.Marshal(map[string]any{
		"server_id": 0,
		"title":     "Cloudflare 封禁扫描 IP",
		"reason":    "高频探测",
		"steps": []map[string]any{
			{"capability": "cf.ip.block", "summary": "封禁", "params": map[string]any{"domain": "example.com", "ips": "10.0.0.8, 198.51.100.99"}},
		},
	})
	planOut, err := a.toolProposePlan(ctx, rawPlan)
	if err != nil || !strings.Contains(planOut, "10.0.0.8：内网地址") {
		t.Fatalf("toolProposePlan cf.ip.block screen = %s, err=%v", planOut, err)
	}

	// 5. All 4 new R0 AI assistant tools + systemPrompt check.
	tools := a.tools()
	for _, name := range []string{"cloudflare_zones", "cloudflare_dns", "cloudflare_security", "audit_cross_cloud"} {
		if _, ok := tools[name]; !ok {
			t.Fatalf("AI tool %s missing from tools()", name)
		}
		if !strings.Contains(systemPrompt, name) {
			t.Fatalf("AI tool %s missing from systemPrompt", name)
		}
	}
	if out, err := a.toolCloudflareZones(ctx, nil); err != nil || !strings.Contains(out, "example.com") || !strings.Contains(out, "SSL模式=strict") {
		t.Fatalf("toolCloudflareZones = %s, err=%v", out, err)
	}
	if out, err := a.toolCloudflareDNS(ctx, json.RawMessage(`{"domain":"example.com"}`)); err != nil || !strings.Contains(out, "blog.example.com") {
		t.Fatalf("toolCloudflareDNS = %s, err=%v", out, err)
	}
	if out, err := a.toolCloudflareSecurity(ctx, json.RawMessage(`{"domain":"example.com"}`)); err != nil || !strings.Contains(out, "198.51.100.77") {
		t.Fatalf("toolCloudflareSecurity = %s, err=%v", out, err)
	}
	if out, err := a.toolAuditCrossCloud(ctx, nil); err != nil || !strings.Contains(out, "跨云 SSL / DNS / WAF / Real-IP 联合巡检") {
		t.Fatalf("toolAuditCrossCloud = %s, err=%v", out, err)
	}

	// 6. Diagnostics bundle records cloudflare=true and NEVER leaks raw token.
	var zipBuf bytes.Buffer
	if err := a.Diagnostics(&zipBuf); err != nil {
		t.Fatalf("Diagnostics: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBuf.Bytes()), int64(zipBuf.Len()))
	if err != nil {
		t.Fatalf("open diagnostics zip: %v", err)
	}
	foundCFSetting := false
	for _, zf := range zr.File {
		rc, _ := zf.Open()
		content, _ := io.ReadAll(rc)
		_ = rc.Close()
		if strings.Contains(string(content), cftest.Token) {
			t.Fatalf("diagnostics file %s leaked raw Cloudflare token!", zf.Name)
		}
		if zf.Name == "miaopanel.json" && strings.Contains(string(content), `"cloudflare": true`) {
			foundCFSetting = true
		}
	}
	if !foundCFSetting {
		t.Fatal("miaopanel.json missing settings.cloudflare=true")
	}

	// 7. ClearCloudflare removes token cleanly.
	cleared := a.ClearCloudflare()
	if cleared.Configured || cleared.Token != "" {
		t.Fatalf("ClearCloudflare = %+v", cleared)
	}
}
