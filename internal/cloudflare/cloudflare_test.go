package cloudflare_test

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
)

func TestVerifyTokenUserAndAccountFallback(t *testing.T) {
	f := cftest.Start(t)
	c := f.Client()
	ctx := context.Background()

	// 1. Standard User API Token via /user/tokens/verify.
	res, err := c.VerifyToken(ctx)
	if err != nil {
		t.Fatalf("VerifyToken user mode failed: %v", err)
	}
	if res.Mode != "user" || res.Status != "active" {
		t.Fatalf("unexpected user verify result: %+v", res)
	}

	// 2. Account API Token (/user/tokens/verify returns 401 -> fallback to /zones?per_page=1).
	f.Lock()
	f.AccountOnlyToken = true
	f.Unlock()
	res, err = c.VerifyToken(ctx)
	if err != nil {
		t.Fatalf("VerifyToken account fallback failed: %v", err)
	}
	if res.Mode != "account" || res.Status != "active" || res.ID != "tok_account_001" {
		t.Fatalf("unexpected account verify result: %+v", res)
	}

	// 3. Invalid token produces friendly Chinese error without leaking token.
	bad := cloudflare.New("wrong-secret-token-value")
	bad.Endpoint = f.URL
	_, err = bad.VerifyToken(ctx)
	if err == nil || !strings.Contains(err.Error(), "Cloudflare API Token") || strings.Contains(err.Error(), "wrong-secret-token-value") {
		t.Fatalf("expected friendly sanitized auth error, got: %v", err)
	}

	// 4. Disabled token status is rejected.
	f.Lock()
	f.AccountOnlyToken = false
	f.TokenStatus = "disabled"
	f.Unlock()
	if _, err := c.VerifyToken(ctx); err == nil || !strings.Contains(err.Error(), "disabled") {
		t.Fatalf("expected disabled token rejection, got: %v", err)
	}
}

func TestZoneByDomainLongestSuffixAndPagination(t *testing.T) {
	f := cftest.Start(t)
	f.Lock()
	f.PageSize = 1
	f.Unlock()
	subZone := f.AddZone("dev.example.com", "active", "full")
	_ = f.AddZone("moved.example.org", "moved", "full")

	c := f.Client()
	ctx := context.Background()

	zones, err := c.Zones(ctx)
	if err != nil || len(zones) != 3 {
		t.Fatalf("Zones paginated read: got %d zones, err=%v", len(zones), err)
	}

	z, ok, err := c.ZoneByDomain(ctx, "api.dev.example.com.")
	if err != nil || !ok || z.ID != subZone.Zone.ID {
		t.Fatalf("expected longest-suffix dev.example.com, got ok=%v zone=%+v err=%v", ok, z, err)
	}

	z, ok, err = c.ZoneByDomain(ctx, "www.example.com")
	if err != nil || !ok || z.Name != "example.com" {
		t.Fatalf("expected example.com, got ok=%v zone=%+v err=%v", ok, z, err)
	}

	// Moved zones are ignored.
	if _, ok, err := c.ZoneByDomain(ctx, "app.moved.example.org"); err != nil || ok {
		t.Fatalf("expected moved zone not to match, got ok=%v err=%v", ok, err)
	}
}

func TestDNSNormalizationForcedProxyTTLAndCRUD(t *testing.T) {
	if got := cloudflare.FQDN("@", "Example.com."); got != "example.com" {
		t.Fatalf("FQDN(@) = %q", got)
	}
	if got := cloudflare.FQDN("blog", "example.com"); got != "blog.example.com" {
		t.Fatalf("FQDN(blog) = %q", got)
	}
	if got := cloudflare.FQDN("blog.example.com", "example.com"); got != "blog.example.com" {
		t.Fatalf("FQDN(already fqdn) = %q", got)
	}
	if got := cloudflare.Subdomain("example.com", "example.com"); got != "@" {
		t.Fatalf("Subdomain(root) = %q", got)
	}
	if got := cloudflare.Subdomain("a.b.example.com.", "example.com"); got != "a.b" {
		t.Fatalf("Subdomain(a.b) = %q", got)
	}

	f := cftest.Start(t)
	c := f.Client()
	ctx := context.Background()

	// Add proxied record with custom TTL=600 -> must force TTL=1!
	added, err := c.AddRecord(ctx, cftest.DefaultZoneID, "example.com", cloudflare.DNSRecord{
		Subdomain: "@",
		Type:      "A",
		Content:   "203.0.113.10",
		Proxied:   true,
		TTL:       600,
		Comment:   "主站",
	})
	if err != nil {
		t.Fatalf("AddRecord failed: %v", err)
	}
	if added.Name != "example.com" || added.Subdomain != "@" || !added.Proxied || added.TTL != 1 {
		t.Fatalf("unexpected added root record: %+v", added)
	}

	// Non-proxiable TXT with Proxied=true is rejected cleanly.
	if _, err := c.AddRecord(ctx, cftest.DefaultZoneID, "example.com", cloudflare.DNSRecord{
		Subdomain: "_verify",
		Type:      "TXT",
		Content:   "token-123",
		Proxied:   true,
	}); err == nil {
		t.Fatal("expected TXT with Proxied=true to fail")
	}

	// Toggle proxy off -> custom TTL 300 preserved; toggle back on -> forced TTL 1.
	updated, err := c.SetRecordProxied(ctx, cftest.DefaultZoneID, added.ID, false, 300)
	if err != nil || updated.Proxied || updated.TTL != 300 {
		t.Fatalf("SetRecordProxied(false, 300) = %+v, err=%v", updated, err)
	}
	updated, err = c.SetRecordProxied(ctx, cftest.DefaultZoneID, added.ID, true, 300)
	if err != nil || !updated.Proxied || updated.TTL != 1 {
		t.Fatalf("SetRecordProxied(true) must force TTL=1, got %+v, err=%v", updated, err)
	}

	// UpdateRecord & DeleteRecord.
	updated, err = c.UpdateRecord(ctx, cftest.DefaultZoneID, "example.com", cloudflare.DNSRecord{
		ID:        added.ID,
		Subdomain: "@",
		Type:      "A",
		Content:   "203.0.113.20",
		Proxied:   false,
		TTL:       600,
		Comment:   "新源站",
	})
	if err != nil || updated.Content != "203.0.113.20" || updated.TTL != 600 {
		t.Fatalf("UpdateRecord failed: %+v, err=%v", updated, err)
	}
	if err := c.DeleteRecord(ctx, cftest.DefaultZoneID, added.ID); err != nil {
		t.Fatalf("DeleteRecord failed: %v", err)
	}
	recs, err := c.RecordsForZone(ctx, cftest.DefaultZoneID, "example.com")
	if err != nil || len(recs) != 1 || recs[0].Subdomain != "blog" {
		t.Fatalf("expected only initial blog record left, got %+v (err=%v)", recs, err)
	}
}

func TestParallelSSLSettingsAndChunkedCachePurge(t *testing.T) {
	f := cftest.Start(t)
	c := f.Client()
	ctx := context.Background()

	ssl, err := c.ZoneSSLSettings(ctx, cftest.DefaultZoneID)
	if err != nil {
		t.Fatalf("ZoneSSLSettings: %v", err)
	}
	if ssl.SSL != "strict" || !ssl.AlwaysUseHTTPS || ssl.MinTLSVersion != "1.2" || ssl.UniversalSSL == nil || !*ssl.UniversalSSL {
		t.Fatalf("unexpected SSL settings: %+v", ssl)
	}

	if err := c.SetSSLMode(ctx, cftest.DefaultZoneID, "full"); err != nil {
		t.Fatalf("SetSSLMode: %v", err)
	}
	if err := c.SetAlwaysUseHTTPS(ctx, cftest.DefaultZoneID, false); err != nil {
		t.Fatalf("SetAlwaysUseHTTPS: %v", err)
	}
	if err := c.SetMinTLSVersion(ctx, cftest.DefaultZoneID, "1.3"); err != nil {
		t.Fatalf("SetMinTLSVersion: %v", err)
	}
	ssl, err = c.ZoneSSLSettings(ctx, cftest.DefaultZoneID)
	if err != nil || ssl.SSL != "full" || ssl.AlwaysUseHTTPS || ssl.MinTLSVersion != "1.3" {
		t.Fatalf("updated SSL settings mismatch: %+v (err=%v)", ssl, err)
	}

	// 65 unique URLs + 5 duplicates -> 65 URLs purged across 3 chunked API calls (30 + 30 + 5).
	var urls []string
	for i := 0; i < 65; i++ {
		urls = append(urls, fmt.Sprintf("https://blog.example.com/p/%d.js", i))
	}
	urls = append(urls, urls[:5]...)
	if err := c.PurgeURLs(ctx, cftest.DefaultZoneID, urls); err != nil {
		t.Fatalf("PurgeURLs(65): %v", err)
	}
	f.Lock()
	zs := f.Zones[0]
	calls, files := zs.PurgeCalls, len(zs.PurgedFiles)
	f.Unlock()
	if calls != 3 || files != 65 {
		t.Fatalf("expected 3 chunked purge calls for 65 files, got calls=%d files=%d", calls, files)
	}

	if err := c.PurgeAll(ctx, cftest.DefaultZoneID); err != nil {
		t.Fatalf("PurgeAll: %v", err)
	}
	f.Lock()
	purgedAll := f.Zones[0].PurgedAll
	f.Unlock()
	if purgedAll != 1 {
		t.Fatalf("expected PurgedAll=1, got %d", purgedAll)
	}
}

func TestFirewallTargetNormalizationAndAccessRules(t *testing.T) {
	cases := []struct {
		in         string
		wantTarget string
		wantVal    string
		wantErr    bool
	}{
		{"198.51.100.7", "ip", "198.51.100.7", false},
		{"198.51.100.7/32", "ip", "198.51.100.7", false},
		{"198.51.100.99/24", "ip_range", "198.51.100.0/24", false},
		{"198.51.99.1/16", "ip_range", "198.51.0.0/16", false},
		{"198.51.100.0/20", "", "", true}, // Cloudflare rejects /20!
		{"2001:db8::abcd", "ip6", "2001:db8::abcd", false},
		{"2001:db8::abcd/128", "ip6", "2001:db8::abcd", false},
		{"2001:db8:1234::1/48", "ip_range", "2001:db8:1234::/48", false},
		{"2001:db8::/56", "", "", true},
		{"not-an-ip", "", "", true},
	}
	for _, tc := range cases {
		target, val, err := cloudflare.TargetForIPOrCIDR(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("TargetForIPOrCIDR(%q) expected error, got (%q, %q)", tc.in, target, val)
			}
			continue
		}
		if err != nil || target != tc.wantTarget || val != tc.wantVal {
			t.Errorf("TargetForIPOrCIDR(%q) = (%q, %q, %v), want (%q, %q, nil)", tc.in, target, val, err, tc.wantTarget, tc.wantVal)
		}
	}

	f := cftest.Start(t)
	c := f.Client()
	ctx := context.Background()

	r1, err := c.CreateIPRule(ctx, cftest.DefaultZoneID, "block", "198.51.100.8/32", "Miao Panel 封禁")
	if err != nil || r1.Configuration.Target != "ip" || r1.Configuration.Value != "198.51.100.8" {
		t.Fatalf("CreateIPRule(/32) = %+v, err=%v", r1, err)
	}
	r2, err := c.CreateIPRule(ctx, cftest.DefaultZoneID, "managed_challenge", "203.0.113.5/24", "Miao Panel 封禁")
	if err != nil || r2.Configuration.Target != "ip_range" || r2.Configuration.Value != "203.0.113.0/24" {
		t.Fatalf("CreateIPRule(/24) = %+v, err=%v", r2, err)
	}
	r3, err := c.CreateIPRule(ctx, cftest.DefaultZoneID, "block", "2001:db8::9/128", "Miao Panel 封禁")
	if err != nil || r3.Configuration.Target != "ip6" || r3.Configuration.Value != "2001:db8::9" {
		t.Fatalf("CreateIPRule(/128) = %+v, err=%v", r3, err)
	}

	rules, err := c.AccessRules(ctx, cftest.DefaultZoneID)
	if err != nil || len(rules) != 3 {
		t.Fatalf("AccessRules: got %d, err=%v", len(rules), err)
	}
	if err := c.DeleteAccessRule(ctx, cftest.DefaultZoneID, r1.ID); err != nil {
		t.Fatalf("DeleteAccessRule: %v", err)
	}
	rules, err = c.AccessRules(ctx, cftest.DefaultZoneID)
	if err != nil || len(rules) != 2 {
		t.Fatalf("AccessRules after delete: got %d, err=%v", len(rules), err)
	}
}
