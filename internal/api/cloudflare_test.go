package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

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

	// 6. DELETE /api/settings/cloudflare clears token.
	w = do(s, "DELETE", "/api/settings/cloudflare", "127.0.0.1:18765", "", true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"configured":false`) {
		t.Fatalf("DELETE settings: %d %s", w.Code, w.Body.String())
	}
}
