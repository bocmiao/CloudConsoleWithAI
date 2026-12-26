package actions

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
)

func cfEnv(t *testing.T) (*Env, *cftest.Fake) {
	t.Helper()
	f := cftest.Start(t)
	return &Env{Cloudflare: f.Client()}, f
}

func runCFApplyAndUndo(t *testing.T, env *Env, capName string, params map[string]any, verifyApplied func(Outcome), verifyUndone func()) {
	t.Helper()
	ctx := context.Background()
	r, err := Resolve(capName, params, "-")
	if err != nil {
		t.Fatalf("Resolve(%s, %v) failed: %v", capName, params, err)
	}
	out := Apply(ctx, env, r, nil)
	if out.Status != StatusDone {
		t.Fatalf("Apply(%s) status=%s log=%v", capName, out.Status, out.Log)
	}
	if verifyApplied != nil {
		verifyApplied(out)
	}
	if !r.Cap.Reversible {
		return
	}
	u := Undo(ctx, env, r, out.Undo)
	if u.Status != StatusUndone {
		t.Fatalf("Undo(%s) status=%s log=%v", capName, u.Status, u.Log)
	}
	if verifyUndone != nil {
		verifyUndone()
	}
}

func TestCloudflareDNSActionsApplyAndUndo(t *testing.T) {
	env, f := cfEnv(t)

	// 1. cf.dns.record.set replacing existing proxied A record blog.example.com -> CNAME, then undo back to A.
	runCFApplyAndUndo(t, env, "cf.dns.record.set", map[string]any{
		"domain":    "example.com",
		"subdomain": "blog",
		"type":      "CNAME",
		"value":     "origin.example.net",
		"proxied":   "on",
	}, func(out Outcome) {
		recs := f.SnapshotRecords("example.com")
		if len(recs) != 1 || recs[0].Type != "CNAME" || recs[0].Content != "origin.example.net" || !recs[0].Proxied || recs[0].TTL != 1 {
			t.Fatalf("after cf.dns.record.set: %+v", recs)
		}
		if strings.Contains(strings.Join(out.Commands, "\n"), cftest.Token) {
			t.Fatal("trace leaked Bearer token")
		}
	}, func() {
		recs := f.SnapshotRecords("example.com")
		if len(recs) != 1 || recs[0].Type != "A" || recs[0].Content != "81.68.79.253" || !recs[0].Proxied {
			t.Fatalf("after undo cf.dns.record.set: %+v", recs)
		}
	})

	// 2. cf.dns.record.add + cf.dns.record.modify + cf.dns.proxy.set + cf.dns.record.delete, each with full undo.
	var addedID string
	rAdd, err := Resolve("cf.dns.record.add", map[string]any{
		"domain":    "example.com",
		"subdomain": "api",
		"type":      "A",
		"value":     "203.0.113.50",
		"proxied":   "off",
		"ttl":       300,
		"remark":    "API 节点",
	}, "-")
	if err != nil {
		t.Fatalf("Resolve add: %v", err)
	}
	outAdd := Apply(context.Background(), env, rAdd, nil)
	if outAdd.Status != StatusDone {
		t.Fatalf("Apply add: %+v", outAdd)
	}
	addedID = outAdd.Result["record_id"]
	if addedID == "" {
		t.Fatalf("expected record_id in Result: %+v", outAdd)
	}

	// Toggle proxy off -> on via subdomain (forces TTL=1), then undo restores proxied=false & TTL=300!
	runCFApplyAndUndo(t, env, "cf.dns.proxy.set", map[string]any{
		"domain":    "example.com",
		"subdomain": "api",
		"proxied":   "on",
	}, func(_ Outcome) {
		for _, rec := range f.SnapshotRecords("example.com") {
			if rec.ID == addedID && (!rec.Proxied || rec.TTL != 1) {
				t.Fatalf("expected api record proxied with TTL=1, got %+v", rec)
			}
		}
	}, func() {
		for _, rec := range f.SnapshotRecords("example.com") {
			if rec.ID == addedID && (rec.Proxied || rec.TTL != 300) {
				t.Fatalf("expected api record restored to unproxied TTL=300, got %+v", rec)
			}
		}
	})

	// Modify api record -> 203.0.113.51, then undo -> 203.0.113.50.
	runCFApplyAndUndo(t, env, "cf.dns.record.modify", map[string]any{
		"domain":    "example.com",
		"record_id": addedID,
		"subdomain": "api",
		"type":      "A",
		"value":     "203.0.113.51",
		"proxied":   "on",
	}, func(_ Outcome) {
		for _, rec := range f.SnapshotRecords("example.com") {
			if rec.ID == addedID && (rec.Content != "203.0.113.51" || !rec.Proxied) {
				t.Fatalf("expected modified api record, got %+v", rec)
			}
		}
	}, func() {
		for _, rec := range f.SnapshotRecords("example.com") {
			if rec.ID == addedID && (rec.Content != "203.0.113.50" || rec.Proxied || rec.TTL != 300 || rec.Comment != "API 节点") {
				t.Fatalf("expected unmodified api record after undo, got %+v", rec)
			}
		}
	})

	// Delete api record, then undo restores it.
	runCFApplyAndUndo(t, env, "cf.dns.record.delete", map[string]any{
		"domain":    "example.com",
		"record_id": addedID,
	}, func(_ Outcome) {
		if len(f.SnapshotRecords("example.com")) != 1 {
			t.Fatalf("expected 1 record after delete, got %+v", f.SnapshotRecords("example.com"))
		}
	}, func() {
		recs := f.SnapshotRecords("example.com")
		if len(recs) != 2 {
			t.Fatalf("expected 2 records after undo delete, got %+v", recs)
		}
	})
}

func TestCloudflareSSLHTTPSCacheAndWAFActions(t *testing.T) {
	env, f := cfEnv(t)

	// 1. cf.ssl.mode.set (strict -> full, undo -> strict; mode=off raises risk to R3).
	rOff, err := Resolve("cf.ssl.mode.set", map[string]any{"domain": "example.com", "mode": "off"}, "-")
	if err != nil || rOff.StepRisk() != core.R3 {
		t.Fatalf("expected cf.ssl.mode.set mode=off to raise risk to R3, got risk=%v err=%v", rOff.StepRisk(), err)
	}
	runCFApplyAndUndo(t, env, "cf.ssl.mode.set", map[string]any{
		"domain": "example.com",
		"mode":   "full",
	}, func(_ Outcome) {
		f.Lock()
		got := f.Zones[0].SSL
		f.Unlock()
		if got != "full" {
			t.Fatalf("expected SSL=full, got %s", got)
		}
	}, func() {
		f.Lock()
		got := f.Zones[0].SSL
		f.Unlock()
		if got != "strict" {
			t.Fatalf("expected SSL restored to strict, got %s", got)
		}
	})

	// 2. cf.https.always.set (on -> off, undo -> on).
	runCFApplyAndUndo(t, env, "cf.https.always.set", map[string]any{
		"domain":  "example.com",
		"enabled": "off",
	}, func(_ Outcome) {
		f.Lock()
		got := f.Zones[0].AlwaysUseHTTPS
		f.Unlock()
		if got {
			t.Fatal("expected AlwaysUseHTTPS=false")
		}
	}, func() {
		f.Lock()
		got := f.Zones[0].AlwaysUseHTTPS
		f.Unlock()
		if !got {
			t.Fatal("expected AlwaysUseHTTPS restored to true")
		}
	})

	// 3. cf.cache.purge (url & all).
	runCFApplyAndUndo(t, env, "cf.cache.purge", map[string]any{
		"domain":  "example.com",
		"type":    "url",
		"targets": "https://blog.example.com/a.css\nhttps://blog.example.com/b.js",
	}, func(_ Outcome) {
		f.Lock()
		files := append([]string(nil), f.Zones[0].PurgedFiles...)
		f.Unlock()
		if !slices.Equal(files, []string{"https://blog.example.com/a.css", "https://blog.example.com/b.js"}) {
			t.Fatalf("unexpected purged files: %v", files)
		}
	}, nil)

	// 4. cf.ip.block & cf.ip.unblock with smart /32 and /24 normalization + non-Miao rule preservation.
	f.SeedAccessRule(cftest.DefaultZoneID, "block", "ip", "198.51.100.200", "管理员手动封禁")

	rBlock, err := Resolve("cf.ip.block", map[string]any{
		"domain": "example.com",
		"ips":    "198.51.100.9/32, 203.0.113.8/24",
		"mode":   "managed_challenge",
	}, "-")
	if err != nil {
		t.Fatalf("Resolve cf.ip.block: %v", err)
	}
	outBlock := Apply(context.Background(), env, rBlock, nil)
	if outBlock.Status != StatusDone {
		t.Fatalf("Apply cf.ip.block: %+v", outBlock)
	}
	blocked := CFBlockedIPs(f.SnapshotAccessRules("example.com"))
	if !slices.Equal(blocked, []string{"198.51.100.9", "203.0.113.0/24"}) {
		t.Fatalf("expected normalized Miao Panel blocked IPs, got %v", blocked)
	}

	// Unblock 198.51.100.9 AND attempt to unblock 198.51.100.200 (manual rule must remain untouched!), then undo unblock!
	runCFApplyAndUndo(t, env, "cf.ip.unblock", map[string]any{
		"domain": "example.com",
		"ips":    "198.51.100.9, 198.51.100.200",
	}, func(_ Outcome) {
		rules := f.SnapshotAccessRules("example.com")
		if len(rules) != 2 { // manual rule + 203.0.113.0/24
			t.Fatalf("expected manual rule kept and .9 removed, got %+v", rules)
		}
	}, func() {
		blockedNow := CFBlockedIPs(f.SnapshotAccessRules("example.com"))
		if len(blockedNow) != 2 {
			t.Fatalf("expected .9 restored on undo unblock, got %v", blockedNow)
		}
	})

	// Finally undo original cf.ip.block -> removes both Miao Panel rules while preserving manual rule!
	uBlock := Undo(context.Background(), env, rBlock, outBlock.Undo)
	if uBlock.Status != StatusUndone {
		t.Fatalf("Undo cf.ip.block: %+v", uBlock)
	}
	remaining := f.SnapshotAccessRules("example.com")
	if len(remaining) != 1 || remaining[0].Configuration.Value != "198.51.100.200" {
		t.Fatalf("expected only manual rule remaining, got %+v", remaining)
	}

	// Validation checks reject private IPs and unsupported /20 IPv4 CIDR on Cloudflare.
	for _, bad := range []map[string]any{
		{"domain": "example.com", "ips": "10.0.0.1"},
		{"domain": "example.com", "ips": "198.51.100.0/20"},
	} {
		if _, err := Resolve("cf.ip.block", bad, "-"); err == nil {
			t.Errorf("expected cf.ip.block to reject %v", bad)
		}
	}
	if _, err := Resolve("cf.dns.record.add", map[string]any{
		"domain": "example.com", "subdomain": "@", "type": "TXT", "value": "hello", "proxied": "on",
	}, "-"); err == nil {
		t.Error("expected TXT with proxied=on to fail validation")
	}
}

func TestCloudflareDescribeAndPolicySync(t *testing.T) {
	desc := Describe()
	if !strings.Contains(desc, "cf.ssl.mode.set（设置 Cloudflare SSL/TLS 加密模式；Cloudflare，不需要服务器）") {
		t.Fatalf("Describe missing Cloudflare capability entry:\n%s", desc)
	}
	// None of the cf.* capabilities in core.Capabilities() may remain in Pending().
	for _, p := range Pending() {
		if strings.HasPrefix(p, "cf.") {
			t.Fatalf("Cloudflare capability %s left in Pending()", p)
		}
	}
	_ = cloudflare.AutoTTL
}
