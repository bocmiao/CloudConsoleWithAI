package cloudflare

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// AutoTTL is Cloudflare's sentinel TTL value meaning "Automatic".
// Cloudflare mandates ttl = 1 whenever proxied == true.
const AutoTTL = 1

// DNSRecord is one Cloudflare DNS record.
type DNSRecord struct {
	ID         string `json:"id"`
	ZoneID     string `json:"zone_id,omitempty"`
	ZoneName   string `json:"zone_name,omitempty"`
	Type       string `json:"type"`
	Name       string `json:"name"`                // FQDN in Cloudflare API, e.g. "blog.example.com" or "example.com"
	Subdomain  string `json:"subdomain,omitempty"` // Miao Panel host record: "@" or "blog"
	Content    string `json:"content"`
	Proxiable  bool   `json:"proxiable,omitempty"`
	Proxied    bool   `json:"proxied"`
	TTL        int    `json:"ttl"` // 1 = Auto
	Priority   *int   `json:"priority,omitempty"`
	Comment    string `json:"comment,omitempty"`
	ModifiedOn string `json:"modified_on,omitempty"`
}

// CanProxyType reports whether Cloudflare allows orange-cloud proxying for typ.
func CanProxyType(typ string) bool {
	switch strings.ToUpper(strings.TrimSpace(typ)) {
	case "A", "AAAA", "CNAME":
		return true
	default:
		return false
	}
}

// FQDN normalizes a Miao Panel subdomain ("@", "blog", "*.dev", or an already
// qualified "blog.example.com") into a Cloudflare FQDN under zoneName.
func FQDN(sub, zoneName string) string {
	sub = normalizeDomain(sub)
	zoneName = normalizeDomain(zoneName)
	if zoneName == "" {
		return sub
	}
	if sub == "" || sub == "@" || sub == zoneName {
		return zoneName
	}
	if strings.HasSuffix(sub, "."+zoneName) {
		return sub
	}
	return sub + "." + zoneName
}

// Subdomain normalizes a Cloudflare FQDN ("example.com", "blog.example.com")
// into Miao Panel's subdomain convention ("@", "blog").
func Subdomain(fqdn, zoneName string) string {
	fqdn = normalizeDomain(fqdn)
	zoneName = normalizeDomain(zoneName)
	if fqdn == "" || fqdn == "@" || (zoneName != "" && fqdn == zoneName) {
		return "@"
	}
	if zoneName != "" && strings.HasSuffix(fqdn, "."+zoneName) {
		return strings.TrimSuffix(fqdn, "."+zoneName)
	}
	return fqdn
}

func enrichRecord(r *DNSRecord, zoneName string) {
	zn := zoneName
	if zn == "" {
		zn = r.ZoneName
	}
	if zn != "" {
		r.ZoneName = normalizeDomain(zn)
		r.Subdomain = Subdomain(r.Name, r.ZoneName)
	} else if r.Subdomain == "" {
		r.Subdomain = normalizeDomain(r.Name)
	}
}

func recordPayload(zoneName string, r DNSRecord) (map[string]any, error) {
	typ := strings.ToUpper(strings.TrimSpace(r.Type))
	if typ == "" {
		return nil, fmt.Errorf("缺少 DNS 记录类型")
	}
	nameInput := strings.TrimSpace(r.Name)
	if nameInput == "" {
		nameInput = strings.TrimSpace(r.Subdomain)
	}
	fqdn := FQDN(nameInput, zoneName)
	if fqdn == "" {
		return nil, fmt.Errorf("缺少 DNS 主机记录名称")
	}
	if r.Proxied && !CanProxyType(typ) {
		return nil, fmt.Errorf("%s 记录不支持开启 Cloudflare 代理（橙云），仅 A、AAAA、CNAME 支持", typ)
	}
	proxied := r.Proxied && CanProxyType(typ)
	ttl := r.TTL
	if proxied || ttl <= 0 {
		ttl = AutoTTL
	}
	body := map[string]any{
		"type":    typ,
		"name":    fqdn,
		"content": strings.TrimSpace(r.Content),
		"proxied": proxied,
		"ttl":     ttl,
		"comment": strings.TrimSpace(r.Comment),
	}
	if typ == "MX" {
		prio := 10
		if r.Priority != nil && *r.Priority > 0 {
			prio = *r.Priority
		}
		body["priority"] = prio
	} else if r.Priority != nil {
		body["priority"] = *r.Priority
	}
	return body, nil
}

// Records lists every DNS record of zoneID across all pages.
func (c *Client) Records(ctx context.Context, zoneID string) ([]DNSRecord, error) {
	return c.RecordsForZone(ctx, zoneID, "")
}

// RecordsForZone lists every DNS record of zoneID and normalizes Subdomain
// against zoneName (even when Cloudflare's API omits zone_name).
func (c *Client) RecordsForZone(ctx context.Context, zoneID, zoneName string) ([]DNSRecord, error) {
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records"
	var all []DNSRecord
	for page := 1; ; page++ {
		q := url.Values{
			"per_page": []string{"100"},
			"page":     []string{strconv.Itoa(page)},
		}
		var batch []DNSRecord
		info, err := c.do(ctx, http.MethodGet, path, q, nil, &batch)
		if err != nil {
			return all, err
		}
		for i := range batch {
			enrichRecord(&batch[i], zoneName)
		}
		all = append(all, batch...)
		if len(batch) == 0 {
			break
		}
		if info != nil {
			if (info.TotalPages > 0 && page >= info.TotalPages) || (info.TotalCount > 0 && len(all) >= info.TotalCount) {
				break
			}
		} else if len(batch) < 100 {
			break
		}
	}
	return all, nil
}

// Record fetches a single DNS record by ID.
func (c *Client) Record(ctx context.Context, zoneID, recordID string) (DNSRecord, error) {
	var rec DNSRecord
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records/" + url.PathEscape(strings.TrimSpace(recordID))
	if _, err := c.do(ctx, http.MethodGet, path, nil, nil, &rec); err != nil {
		return DNSRecord{}, err
	}
	enrichRecord(&rec, "")
	return rec, nil
}

// AddRecord creates a DNS record in zoneID (normalizing Subdomain/Name via
// zoneName and forcing ttl = 1 when proxied).
func (c *Client) AddRecord(ctx context.Context, zoneID, zoneName string, rec DNSRecord) (DNSRecord, error) {
	body, err := recordPayload(zoneName, rec)
	if err != nil {
		return DNSRecord{}, err
	}
	var out DNSRecord
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records"
	if _, err := c.do(ctx, http.MethodPost, path, nil, body, &out); err != nil {
		return DNSRecord{}, err
	}
	enrichRecord(&out, zoneName)
	return out, nil
}

// UpdateRecord replaces an existing DNS record (rec.ID) via PUT.
func (c *Client) UpdateRecord(ctx context.Context, zoneID, zoneName string, rec DNSRecord) (DNSRecord, error) {
	if strings.TrimSpace(rec.ID) == "" {
		return DNSRecord{}, fmt.Errorf("缺少 DNS 记录 ID")
	}
	body, err := recordPayload(zoneName, rec)
	if err != nil {
		return DNSRecord{}, err
	}
	var out DNSRecord
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records/" + url.PathEscape(strings.TrimSpace(rec.ID))
	if _, err := c.do(ctx, http.MethodPut, path, nil, body, &out); err != nil {
		return DNSRecord{}, err
	}
	enrichRecord(&out, zoneName)
	return out, nil
}

// SetRecordProxied toggles a record's orange/grey cloud proxy status via PATCH,
// automatically forcing ttl = 1 when proxied is true.
func (c *Client) SetRecordProxied(ctx context.Context, zoneID, recordID string, proxied bool, ttl int) (DNSRecord, error) {
	if proxied || ttl <= 0 {
		ttl = AutoTTL
	}
	body := map[string]any{
		"proxied": proxied,
		"ttl":     ttl,
	}
	var out DNSRecord
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records/" + url.PathEscape(strings.TrimSpace(recordID))
	if _, err := c.do(ctx, http.MethodPatch, path, nil, body, &out); err != nil {
		return DNSRecord{}, err
	}
	enrichRecord(&out, "")
	return out, nil
}

// DeleteRecord deletes a DNS record by ID.
func (c *Client) DeleteRecord(ctx context.Context, zoneID, recordID string) error {
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/dns_records/" + url.PathEscape(strings.TrimSpace(recordID))
	_, err := c.do(ctx, http.MethodDelete, path, nil, nil, nil)
	return err
}
