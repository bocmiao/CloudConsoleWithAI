package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare/cftest"
)

func TestCloudflareAndCrossCloudAuditEndpoints(t *testing.T) {
	s := newServer(t)
	cf := cftest.Start(t)
	s.app.CloudflareEndpoint = cf.URL
	cf.Lock()
	cf.Zones[0].SSL = "off"
	cf.Unlock()
	cf.SeedRecord(cftest.DefaultZoneID, cloudflare.DNSRecord{
		Type: "A", Subdomain: "direct", Content: "81.68.79.253", Proxied: false, TTL: 300,
	})

	// 1. GET /api/settings/cloudflare starts unconfigured.
	w := do(s, "GET", "/api/settings/cloudflare", "127.0.0.1:18765", "", true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"configured":false`) {
		t.Fatalf("GET unconfigured: %d %s", w.Code, w.Body.String())
	}

	// 2. PUT /api/settings/cloudflare stores and masks token.
	w = do(s, "PUT", "/api/settings/cloudflare", "127.0.0.1:18765", `{"token":"`+cftest.Token+`"}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"configured":true`) || strings.Contains(w.Body.String(), cftest.Token) {
		t.Fatalf("PUT settings: %d %s", w.Code, w.Body.String())
	}

	// 3. POST /api/settings/cloudflare/test verifies token.
	w = do(s, "POST", "/api/settings/cloudflare/test", "127.0.0.1:18765", `{}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "验证通过") {
		t.Fatalf("POST test: %d %s", w.Code, w.Body.String())
	}

	// 4. GET /api/cloudflare/zones returns enriched zones.
	w = do(s, "GET", "/api/cloudflare/zones?domain=example.com", "127.0.0.1:18765", "", true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"name":"example.com"`) || !strings.Contains(w.Body.String(), `"ssl":"off"`) {
		t.Fatalf("GET zones: %d %s", w.Code, w.Body.String())
	}

	// 5. GET /api/cloud/audit returns deterministic findings (CF_SSL_OFF + DNS_ORIGIN_IP_LEAK).
	w = do(s, "GET", "/api/cloud/audit?domain=example.com", "127.0.0.1:18765", "", true)
	if w.Code != http.StatusOK {
		t.Fatalf("GET audit: %d %s", w.Code, w.Body.String())
	}
	var auditResp map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &auditResp); err != nil {
		t.Fatalf("decode audit: %v", err)
	}
	if !strings.Contains(w.Body.String(), "CF_SSL_OFF") || !strings.Contains(w.Body.String(), "DNS_ORIGIN_IP_LEAK") {
		t.Fatalf("expected CF_SSL_OFF and DNS_ORIGIN_IP_LEAK in audit response: %s", w.Body.String())
	}

	// 6. POST /api/cloudflare/plan proposes SSL mode & cache purge checklists.
	w = do(s, "POST", "/api/cloudflare/plan", "127.0.0.1:18765", `{"op":"ssl_mode","domain":"example.com","mode":"strict"}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"cf.ssl.mode.set"`) {
		t.Fatalf("POST /api/cloudflare/plan ssl_mode: %d %s", w.Code, w.Body.String())
	}
	w = do(s, "POST", "/api/cloudflare/plan", "127.0.0.1:18765", `{"op":"cache_purge","domain":"example.com","targets":["/app.js"]}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"cf.cache.purge"`) || !strings.Contains(w.Body.String(), "https://example.com/app.js") {
		t.Fatalf("POST /api/cloudflare/plan cache_purge: %d %s", w.Code, w.Body.String())
	}

	// 7. POST /api/cloud/audit/plan turns finding remediations into an executable Checklist Plan.
	w = do(s, "POST", "/api/cloud/audit/plan", "127.0.0.1:18765",
		`{"code":"CF_SSL_OFF","domain":"example.com","title":"修复 SSL 关闭","remediations":[{"capability":"cf.ssl.mode.set","summary":"开启 Full","params":{"domain":"example.com","mode":"full"}}]}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"status":"proposed"`) {
		t.Fatalf("POST /api/cloud/audit/plan: %d %s", w.Code, w.Body.String())
	}

	// 8. POST /api/sites/migrate-plan (dryRun=true) returns deterministic cross-panel migration preflight.
	srcSv, _ := s.app.AddServer(app.AddServerRequest{Name: "bt-src", Host: "203.0.113.10", Port: 22, Username: "root", AuthKind: "password", Password: "pw"})
	_ = s.app.Store.SaveProfile(srcSv.ID, "== system ==\nos: Debian 12\n== db ==\n-- db processes --\npid=100 rss_mb=200 mysqld\n", "bt")
	dstSv, _ := s.app.AddServer(app.AddServerRequest{Name: "1p-dst", Host: "198.51.100.88", Port: 22, Username: "root", AuthKind: "password", Password: "pw"})
	_ = s.app.Store.SaveProfile(dstSv.ID, "== system ==\nos: Ubuntu 24.04\n", "1panel")
	w = do(s, "POST", "/api/sites/migrate-plan", "127.0.0.1:18765",
		`{"sourceServerId":1,"targetServerId":2,"domain":"blog.example.com","targetType":"proxy","targetProxy":"http://127.0.0.1:8080","dryRun":true}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"provider":"cloudflare"`) || !strings.Contains(w.Body.String(), `"hasDatabase":true`) {
		t.Fatalf("POST /api/sites/migrate-plan: %d %s", w.Code, w.Body.String())
	}

	// 9. DELETE /api/settings/cloudflare clears token.
	w = do(s, "DELETE", "/api/settings/cloudflare", "127.0.0.1:18765", "", true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"configured":false`) {
		t.Fatalf("DELETE settings: %d %s", w.Code, w.Body.String())
	}
}
