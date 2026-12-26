package cloudflare

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
)

// PurgeBatchSize is Cloudflare API v4's per-call URL limit for purge_cache.
const PurgeBatchSize = 30

// TokenVerifyResult describes a verified Cloudflare API Token.
type TokenVerifyResult struct {
	ID     string `json:"id,omitempty"`
	Status string `json:"status"`
	// Mode is "user" for User API Tokens or "account" for Account API Tokens.
	Mode string `json:"mode"`
}

// ZonePlan is the plan attached to a Cloudflare zone.
type ZonePlan struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ZoneAccount is the Cloudflare account owning a zone.
type ZoneAccount struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Zone is one Cloudflare site (domain).
type Zone struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Status      string      `json:"status"` // active, pending, initializing, moved
	Paused      bool        `json:"paused"`
	Type        string      `json:"type"` // full, partial, secondary
	NameServers []string    `json:"name_servers"`
	Plan        ZonePlan    `json:"plan"`
	Account     ZoneAccount `json:"account"`
}

// SSLSettings aggregates a zone's edge SSL/TLS posture.
type SSLSettings struct {
	SSL            string `json:"ssl"` // off, flexible, full, strict
	AlwaysUseHTTPS bool   `json:"alwaysUseHttps"`
	MinTLSVersion  string `json:"minTlsVersion"` // 1.0, 1.1, 1.2, 1.3
	UniversalSSL   *bool  `json:"universalSsl,omitempty"`
}

// VerifyToken checks whether c.Token is active. It tries /user/tokens/verify
// first (User API Tokens) and seamlessly falls back to /zones?per_page=1
// (plus /accounts/{id}/tokens/verify when available) for Account API Tokens.
func (c *Client) VerifyToken(ctx context.Context) (TokenVerifyResult, error) {
	var userRes struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	_, err := c.do(ctx, http.MethodGet, "/user/tokens/verify", nil, nil, &userRes)
	if err == nil {
		status := strings.ToLower(strings.TrimSpace(userRes.Status))
		if status == "" {
			status = "active"
		}
		if status != "active" {
			return TokenVerifyResult{}, fmt.Errorf("Cloudflare API Token 未处于可用状态（%s）", status)
		}
		return TokenVerifyResult{ID: userRes.ID, Status: status, Mode: "user"}, nil
	}
	if !isAuthFailure(err) {
		return TokenVerifyResult{}, err
	}

	// Account-owned tokens return 401/403/1000 on /user/tokens/verify;
	// verify by listing one zone under the token's scope.
	q := url.Values{"per_page": []string{"1"}, "page": []string{"1"}}
	var zones []Zone
	if _, zerr := c.do(ctx, http.MethodGet, "/zones", q, nil, &zones); zerr != nil {
		return TokenVerifyResult{}, zerr
	}
	res := TokenVerifyResult{Status: "active", Mode: "account"}
	if len(zones) > 0 && zones[0].Account.ID != "" {
		var accRes struct {
			ID     string `json:"id"`
			Status string `json:"status"`
		}
		if _, aerr := c.do(ctx, http.MethodGet, "/accounts/"+url.PathEscape(zones[0].Account.ID)+"/tokens/verify", nil, nil, &accRes); aerr == nil {
			status := strings.ToLower(strings.TrimSpace(accRes.Status))
			if status != "" && status != "active" {
				return TokenVerifyResult{}, fmt.Errorf("Cloudflare Account API Token 未处于可用状态（%s）", status)
			}
			res.ID = accRes.ID
		}
	}
	return res, nil
}

// Zones lists every zone visible to the token across all pages.
func (c *Client) Zones(ctx context.Context) ([]Zone, error) {
	var all []Zone
	for page := 1; ; page++ {
		q := url.Values{
			"per_page": []string{"50"},
			"page":     []string{strconv.Itoa(page)},
		}
		var batch []Zone
		info, err := c.do(ctx, http.MethodGet, "/zones", q, nil, &batch)
		if err != nil {
			return all, err
		}
		all = append(all, batch...)
		if len(batch) == 0 {
			break
		}
		if info != nil {
			if (info.TotalPages > 0 && page >= info.TotalPages) || (info.TotalCount > 0 && len(all) >= info.TotalCount) {
				break
			}
		} else if len(batch) < 50 {
			break
		}
	}
	return all, nil
}

func normalizeDomain(d string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(d)), ".")
}

// ZoneFor finds the zone a domain belongs to by longest suffix match,
// preferring active/pending zones over moved/deactivated ones.
func ZoneFor(zones []Zone, domain string) (Zone, bool) {
	domain = normalizeDomain(domain)
	if domain == "" {
		return Zone{}, false
	}
	rank := func(z Zone) int {
		switch strings.ToLower(z.Status) {
		case "active":
			return 3
		case "pending", "initializing":
			return 2
		case "moved", "deactivated", "deleted":
			return 0
		default:
			return 1
		}
	}
	var best Zone
	bestRank := -1
	for _, z := range zones {
		zn := normalizeDomain(z.Name)
		if zn == "" || (domain != zn && !strings.HasSuffix(domain, "."+zn)) {
			continue
		}
		r := rank(z)
		if r == 0 {
			continue
		}
		if len(zn) > len(normalizeDomain(best.Name)) || (len(zn) == len(normalizeDomain(best.Name)) && r > bestRank) {
			best = z
			bestRank = r
		}
	}
	return best, best.ID != ""
}

// ZoneByDomain resolves the longest-suffix Cloudflare zone for domain.
func (c *Client) ZoneByDomain(ctx context.Context, domain string) (Zone, bool, error) {
	zones, err := c.Zones(ctx)
	if err != nil {
		return Zone{}, false, err
	}
	z, ok := ZoneFor(zones, domain)
	return z, ok, nil
}

// ZoneSSLSettings reads a zone's SSL mode, Always Use HTTPS, Min TLS Version,
// and Universal SSL status in parallel.
func (c *Client) ZoneSSLSettings(ctx context.Context, zoneID string) (SSLSettings, error) {
	zonePath := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID))
	var (
		out      SSLSettings
		sslErr   error
		httpsErr error
		tlsErr   error
		wg       sync.WaitGroup
	)
	wg.Add(4)
	go func() {
		defer wg.Done()
		var res struct {
			Value string `json:"value"`
		}
		if _, err := c.do(ctx, http.MethodGet, zonePath+"/settings/ssl", nil, nil, &res); err != nil {
			sslErr = err
			return
		}
		out.SSL = strings.ToLower(strings.TrimSpace(res.Value))
	}()
	go func() {
		defer wg.Done()
		var res struct {
			Value string `json:"value"`
		}
		if _, err := c.do(ctx, http.MethodGet, zonePath+"/settings/always_use_https", nil, nil, &res); err != nil {
			httpsErr = err
			return
		}
		out.AlwaysUseHTTPS = strings.EqualFold(strings.TrimSpace(res.Value), "on")
	}()
	go func() {
		defer wg.Done()
		var res struct {
			Value string `json:"value"`
		}
		if _, err := c.do(ctx, http.MethodGet, zonePath+"/settings/min_tls_version", nil, nil, &res); err != nil {
			tlsErr = err
			return
		}
		out.MinTLSVersion = strings.TrimSpace(res.Value)
	}()
	go func() {
		defer wg.Done()
		var res struct {
			Enabled *bool `json:"enabled"`
		}
		if _, err := c.do(ctx, http.MethodGet, zonePath+"/ssl/universal/settings", nil, nil, &res); err == nil && res.Enabled != nil {
			v := *res.Enabled
			out.UniversalSSL = &v
		}
	}()
	wg.Wait()

	if sslErr != nil {
		return out, sslErr
	}
	if httpsErr != nil {
		return out, httpsErr
	}
	if tlsErr != nil {
		return out, tlsErr
	}
	return out, nil
}

// SetSSLMode sets a zone's SSL/TLS encryption mode (off, flexible, full, strict).
func (c *Client) SetSSLMode(ctx context.Context, zoneID, mode string) error {
	mode = strings.ToLower(strings.TrimSpace(mode))
	switch mode {
	case "off", "flexible", "full", "strict":
	default:
		return fmt.Errorf("不支持的 Cloudflare SSL 模式 %q（可选 off、flexible、full、strict）", mode)
	}
	_, err := c.do(ctx, http.MethodPatch, "/zones/"+url.PathEscape(strings.TrimSpace(zoneID))+"/settings/ssl", nil, map[string]string{"value": mode}, nil)
	return err
}

// SetAlwaysUseHTTPS toggles Always Use HTTPS on a zone.
func (c *Client) SetAlwaysUseHTTPS(ctx context.Context, zoneID string, on bool) error {
	val := "off"
	if on {
		val = "on"
	}
	_, err := c.do(ctx, http.MethodPatch, "/zones/"+url.PathEscape(strings.TrimSpace(zoneID))+"/settings/always_use_https", nil, map[string]string{"value": val}, nil)
	return err
}

// SetMinTLSVersion sets a zone's minimum TLS version (1.0, 1.1, 1.2, 1.3).
func (c *Client) SetMinTLSVersion(ctx context.Context, zoneID, ver string) error {
	ver = strings.TrimSpace(ver)
	switch ver {
	case "1.0", "1.1", "1.2", "1.3":
	default:
		return fmt.Errorf("不支持的最低 TLS 版本 %q（可选 1.0、1.1、1.2、1.3）", ver)
	}
	_, err := c.do(ctx, http.MethodPatch, "/zones/"+url.PathEscape(strings.TrimSpace(zoneID))+"/settings/min_tls_version", nil, map[string]string{"value": ver}, nil)
	return err
}

// PurgeAll purges every cached file in the zone.
func (c *Client) PurgeAll(ctx context.Context, zoneID string) error {
	_, err := c.do(ctx, http.MethodPost, "/zones/"+url.PathEscape(strings.TrimSpace(zoneID))+"/purge_cache", nil, map[string]bool{"purge_everything": true}, nil)
	return err
}

// PurgeURLs purges specific URLs from Cloudflare's edge cache, automatically
// batching requests in chunks of 30 URLs per API call.
func (c *Client) PurgeURLs(ctx context.Context, zoneID string, urls []string) error {
	var clean []string
	seen := map[string]bool{}
	for _, u := range urls {
		u = strings.TrimSpace(u)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		clean = append(clean, u)
	}
	if len(clean) == 0 {
		return fmt.Errorf("请至少填写一个要刷新的完整 URL")
	}
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/purge_cache"
	for start := 0; start < len(clean); start += PurgeBatchSize {
		end := min(start+PurgeBatchSize, len(clean))
		if _, err := c.do(ctx, http.MethodPost, path, nil, map[string]any{"files": clean[start:end]}, nil); err != nil {
			return err
		}
	}
	return nil
}
