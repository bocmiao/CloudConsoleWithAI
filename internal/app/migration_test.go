package app

import (
	"context"
	"net"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/bocmiao/CloudConsoleWithAI/internal/actions"
	"github.com/bocmiao/CloudConsoleWithAI/internal/btpanel/btpaneltest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx/sshtest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

func btServerAtIP(t *testing.T, a *App, publicIP string) (store.Server, *btpaneltest.Fake) {
	t.Helper()
	f := btpaneltest.New()
	web := httptest.NewServer(f)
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
		Name:     "bt-" + publicIP,
		Host:     publicIP,
		Port:     22,
		Username: "root",
		AuthKind: "password",
		Password: "pw",
	})
	if err != nil {
		t.Fatalf("AddServer(%s): %v", publicIP, err)
	}
	if err := a.Store.SaveProfile(sv.ID, "== system ==\nos: CentOS 7\n== db ==\n-- db processes --\npid=1201 rss_mb=420 mysqld\n", "bt"); err != nil {
		t.Fatal(err)
	}
	_, portStr, _ := net.SplitHostPort(web.Listener.Addr().String())
	p, _ := strconv.Atoi(portStr)
	if _, err := a.SaveBT(sv.ID, BTSettings{Port: p}, f.Key); err != nil {
		t.Fatal(err)
	}
	sv, _ = a.Store.GetServer(sv.ID)
	return sv, f
}

func TestSiteMigrationBaotaTo1PanelWithCloudflareCutoverAndUndo(t *testing.T) {
	a, cf := cfApp(t)
	ctx := context.Background()

	// Seed Cloudflare zone flexible mode with shop.example.com pointing to old Baota IP 203.0.113.10.
	cf.Lock()
	cf.Zones[0].SSL = "flexible"
	cf.Unlock()
	cf.SeedRecord(cftest.DefaultZoneID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "shop", Content: "203.0.113.10", Proxied: true, TTL: 1,
	})

	// 1. Source Baota server with shop.example.com + extra bound domain alt.example.com.
	srcSv, btFake := btServerAtIP(t, a, "203.0.113.10")
	btFake.AddSite("shop.example.com")
	// Add an extra domain on Baota via ProposeWebsite to verify extra domain migration.
	domPlan, err := a.ProposeWebsite(ctx, SiteRequest{
		ServerID: srcSv.ID, Site: "shop.example.com", Op: "domain_add", Domain: "alt.example.com", Port: 80,
	})
	if err != nil {
		t.Fatalf("add bt domain: %v", err)
	}
	if _, err := a.ExecutePlan(domPlan.ID, []int{0}); err != nil {
		t.Fatal(err)
	}
	waitPlan(t, a, domPlan.ID)
	_ = a.Store.SaveProfile(srcSv.ID, "== system ==\nos: CentOS 7\n== db ==\n-- db processes --\npid=1201 rss_mb=420 mysqld\n", "bt")

	// 2. Target 1Panel server at 198.51.100.55 with a pre-existing wildcard certificate.
	dstSv, opFake := panelServerAtIP(t, a, "198.51.100.55")
	opFake.AddSSL("example.com", []string{"example.com", "*.example.com"}, 75)

	// 3. Dry-run preflight first: verifies source Baota PHP & DB warnings, target OpenResty & cert match,
	// Cloudflare flexible loop protection (PlannedHTTPMode == HTTPAlso), and creates zero DB plans.
	plansBefore, _ := a.Plans(50)
	preview, err := a.PreviewSiteMigration(ctx, SiteMigrationRequest{
		SourceServerID: srcSv.ID,
		TargetServerID: dstSv.ID,
		Domain:         "shop.example.com",
		TargetType:     "proxy",
		TargetProxy:    "http://127.0.0.1:8080",
	})
	if err != nil {
		t.Fatalf("PreviewSiteMigration: %v", err)
	}
	if !preview.Ready {
		t.Fatalf("expected preflight Ready=true, checks=%+v", preview.Checks)
	}
	if !preview.Source.SiteFound || !preview.Source.HasDatabase || len(preview.Source.Domains) != 2 {
		t.Fatalf("unexpected source summary: %+v", preview.Source)
	}
	if preview.Target.MatchingCert != "example.com" || preview.Target.PlannedHTTPMode != "HTTPAlso" {
		t.Fatalf("expected wildcard cert match & HTTPAlso loop protection, got %+v", preview.Target)
	}
	if preview.Cutover.Provider != "cloudflare" || preview.Cutover.CurrentOrigin != "203.0.113.10" || preview.Cutover.TargetOrigin != "198.51.100.55" {
		t.Fatalf("unexpected cutover: %+v", preview.Cutover)
	}
	plansAfterPreview, _ := a.Plans(50)
	if len(plansAfterPreview) != len(plansBefore) {
		t.Fatalf("PreviewSiteMigration wrote a plan during read-only preflight!")
	}

	// 4. Propose and execute the staged migration plan end-to-end, then test 1-click Undo rollback!
	res, err := a.ProposeSiteMigration(ctx, SiteMigrationRequest{
		SourceServerID: srcSv.ID,
		TargetServerID: dstSv.ID,
		Domain:         "shop.example.com",
		TargetType:     "proxy",
		TargetProxy:    "http://127.0.0.1:8080",
	})
	if err != nil || res.Plan == nil {
		t.Fatalf("ProposeSiteMigration: %v, res=%+v", err, res)
	}
	var idxs []int
	for i := range res.Plan.StepList {
		idxs = append(idxs, i)
	}
	if _, err := a.ExecutePlan(res.Plan.ID, idxs); err != nil {
		t.Fatalf("ExecutePlan: %v", err)
	}
	done := waitPlan(t, a, res.Plan.ID)
	for i, st := range done.StepList {
		if st.Status != actions.StatusDone {
			t.Fatalf("step %d (%s) failed: %+v", i, st.Capability, st)
		}
	}
	_ = a.Store.SaveProfile(dstSv.ID, "", "1panel")

	// Verify Cloudflare record now points to new 1Panel IP 198.51.100.55 with orange cloud kept on.
	dnsView, err := a.CloudflareDNSInspect(ctx, "example.com", "shop", false)
	if err != nil || len(dnsView.Records) != 1 || dnsView.Records[0].Content != "198.51.100.55" || !dnsView.Records[0].Proxied {
		t.Fatalf("expected Cloudflare shop.example.com switched to 198.51.100.55 (proxied), got %+v (%v)", dnsView, err)
	}

	// Undo the final traffic-cutover step -> instant rollback back to old Baota origin 203.0.113.10!
	cutIdx := len(done.StepList) - 1
	if done.StepList[cutIdx].Capability != "cf.dns.record.set" {
		t.Fatalf("expected last step to be cf.dns.record.set, got %s", done.StepList[cutIdx].Capability)
	}
	if _, err := a.UndoStep(ctx, done.ID, cutIdx); err != nil {
		t.Fatalf("UndoStep cutover: %v", err)
	}
	rolledBack, err := a.CloudflareDNSInspect(ctx, "example.com", "shop", false)
	if err != nil || len(rolledBack.Records) != 1 || rolledBack.Records[0].Content != "203.0.113.10" {
		t.Fatalf("expected instant rollback to 203.0.113.10, got %+v (%v)", rolledBack, err)
	}
}

func TestCloudflareAndCrossCloudAuditPlanProposals(t *testing.T) {
	a, cf := cfApp(t)
	ctx := context.Background()
	cf.Lock()
	cf.Zones[0].SSL = "off"
	cf.Unlock()

	rep, err := a.AuditCrossCloud(ctx, "example.com")
	if err != nil || len(rep.Findings) == 0 {
		t.Fatalf("AuditCrossCloud: %+v, %v", rep, err)
	}
	var sslFinding *CrossCloudFinding
	for i := range rep.Findings {
		if rep.Findings[i].Code == AuditCFSSLOff {
			sslFinding = &rep.Findings[i]
			break
		}
	}
	if sslFinding == nil {
		t.Fatalf("expected CF_SSL_OFF finding, got %+v", rep.Findings)
	}

	plan, err := a.ProposeCrossCloudAudit(ctx, AuditPlanRequest{
		Code:         sslFinding.Code,
		Domain:       sslFinding.Domain,
		Title:        sslFinding.Title,
		Detail:       sslFinding.Detail,
		ServerID:     sslFinding.ServerID,
		Remediations: sslFinding.Remediations,
	})
	if err != nil {
		t.Fatalf("ProposeCrossCloudAudit: %v", err)
	}
	if len(plan.StepList) != 2 {
		t.Fatalf("expected 2 remediation steps, got %+v", plan.StepList)
	}
	if _, err := a.ExecutePlan(plan.ID, []int{0, 1}); err != nil {
		t.Fatalf("ExecutePlan: %v", err)
	}
	done := waitPlan(t, a, plan.ID)
	if done.StepList[0].Status != actions.StatusDone || done.StepList[1].Status != actions.StatusDone {
		t.Fatalf("audit remediation plan did not finish cleanly: %+v", done.StepList)
	}
	zones, err := a.CloudflareZones(ctx, "example.com")
	if err != nil || len(zones) != 1 || zones[0].SSL == "off" || !zones[0].AlwaysUseHTTPS {
		t.Fatalf("expected zone SSL fixed & AlwaysUseHTTPS enabled, got %+v (%v)", zones, err)
	}
}
