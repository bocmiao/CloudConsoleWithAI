// Package cftest provides an in-memory fake of Cloudflare API v4 for fast,
// deterministic offline unit testing across internal/cloudflare,
// internal/actions, internal/app, and internal/mcp.
package cftest

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
)

// Default test credentials and IDs.
const (
	Token         = "cf_test_token_0123456789abcdef0123456789"
	DefaultZoneID = "023e105f4ecef8ad9ca31a8372d0c353"
	AccountID     = "01a7362d577a6c3019a474fd6f485823"
)

// ZoneState holds the mutable state of one Cloudflare zone inside Fake.
type ZoneState struct {
	Zone           cloudflare.Zone
	SSL            string // off, flexible, full, strict
	AlwaysUseHTTPS bool
	MinTLSVersion  string
	UniversalSSL   bool
	Records        []cloudflare.DNSRecord
	AccessRules    []cloudflare.AccessRule
	PurgedAll      int
	PurgedFiles    []string
	PurgeCalls     int
}

// Fake is an in-memory Cloudflare API v4 server.
type Fake struct {
	URL string

	mu sync.Mutex
	// ExpectedToken is checked against Authorization: Bearer <token>.
	ExpectedToken string
	// TokenStatus is returned by token verify endpoints ("active", "disabled", ...).
	TokenStatus string
	// AccountOnlyToken simulates an Account API Token that returns 401/1000
	// on /user/tokens/verify while succeeding on /zones and /accounts/{id}/tokens/verify.
	AccountOnlyToken bool
	// PageSize caps per_page when > 0 to exercise client pagination.
	PageSize int
	// Enterprise allows prefix/host/tag cache purges when true.
	Enterprise bool
	// DeniedSubpath makes requests whose path contains DeniedSubpath fail with 403/9109.
	DeniedSubpath string
	// FailSubpath makes requests whose path contains FailSubpath fail with 500.
	FailSubpath string

	Zones  []*ZoneState
	Calls  []string // "METHOD /path"
	nextID int
}

// New creates a Fake pre-seeded with an active zone "example.com" (strict SSL,
// Always Use HTTPS on, TLS 1.2) and one proxied A record "blog.example.com".
func New() *Fake {
	f := &Fake{
		ExpectedToken: Token,
		TokenStatus:   "active",
		nextID:        100,
	}
	z := f.AddZoneWithID(DefaultZoneID, "example.com", "active", "strict")
	z.AlwaysUseHTTPS = true
	z.MinTLSVersion = "1.2"
	z.UniversalSSL = true
	f.SeedRecord(DefaultZoneID, cloudflare.DNSRecord{
		ID:        "rec_blog_initial_0001",
		Type:      "A",
		Name:      "blog.example.com",
		Content:   "81.68.79.253",
		Proxiable: true,
		Proxied:   true,
		TTL:       1,
	})
	return f
}

// Start launches Fake on a local httptest.Server and registers cleanup on t.
func Start(t *testing.T) *Fake {
	t.Helper()
	f := New()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	f.URL = srv.URL
	return f
}

// Client returns a cloudflare.Client pointed at Fake.
func (f *Fake) Client() *cloudflare.Client {
	c := cloudflare.New(f.ExpectedToken)
	c.Endpoint = f.URL
	return c
}

func (f *Fake) genID(prefix string) string {
	f.nextID++
	return fmt.Sprintf("%s_%024x", prefix, f.nextID)
}

// AddZone adds a new zone with a generated 32-char ID.
func (f *Fake) AddZone(name, status, sslMode string) *ZoneState {
	f.mu.Lock()
	id := fmt.Sprintf("%032x", len(f.Zones)+2)
	f.mu.Unlock()
	return f.AddZoneWithID(id, name, status, sslMode)
}

// AddZoneWithID adds or replaces a zone with a specific ID.
func (f *Fake) AddZoneWithID(id, name, status, sslMode string) *ZoneState {
	f.mu.Lock()
	defer f.mu.Unlock()
	if status == "" {
		status = "active"
	}
	if sslMode == "" {
		sslMode = "full"
	}
	zs := &ZoneState{
		Zone: cloudflare.Zone{
			ID:          id,
			Name:        strings.ToLower(name),
			Status:      status,
			Type:        "full",
			NameServers: []string{"ada.ns.cloudflare.com", "bob.ns.cloudflare.com"},
			Plan:        cloudflare.ZonePlan{ID: "free", Name: "Free Website"},
			Account:     cloudflare.ZoneAccount{ID: AccountID, Name: "Miao Account"},
		},
		SSL:            sslMode,
		AlwaysUseHTTPS: true,
		MinTLSVersion:  "1.2",
		UniversalSSL:   true,
	}
	for i, existing := range f.Zones {
		if existing.Zone.ID == id {
			f.Zones[i] = zs
			return zs
		}
	}
	f.Zones = append(f.Zones, zs)
	return zs
}

// SeedRecord appends a DNS record directly into a zone's state for test setup.
func (f *Fake) SeedRecord(zoneID string, rec cloudflare.DNSRecord) cloudflare.DNSRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	zs := f.zoneLocked(zoneID)
	if zs == nil {
		return rec
	}
	if rec.ID == "" {
		rec.ID = f.genID("rec")
	}
	rec.Type = strings.ToUpper(rec.Type)
	rec.ZoneID = zs.Zone.ID
	rec.ZoneName = zs.Zone.Name
	rec.Name = cloudflare.FQDN(firstNonEmpty(rec.Name, rec.Subdomain), zs.Zone.Name)
	rec.Subdomain = cloudflare.Subdomain(rec.Name, zs.Zone.Name)
	rec.Proxiable = cloudflare.CanProxyType(rec.Type)
	if !rec.Proxiable {
		rec.Proxied = false
	}
	if rec.Proxied || rec.TTL <= 0 {
		rec.TTL = 1
	}
	rec.ModifiedOn = time.Now().UTC().Format(time.RFC3339)
	zs.Records = append(zs.Records, rec)
	return rec
}

// SeedAccessRule appends a WAF IP Access Rule directly into a zone's state.
func (f *Fake) SeedAccessRule(zoneID, mode, target, value, notes string) cloudflare.AccessRule {
	f.mu.Lock()
	defer f.mu.Unlock()
	zs := f.zoneLocked(zoneID)
	rule := cloudflare.AccessRule{
		ID:            f.genID("rule"),
		Mode:          mode,
		Configuration: cloudflare.AccessRuleConfig{Target: target, Value: value},
		Notes:         notes,
		CreatedOn:     time.Now().UTC().Format(time.RFC3339),
	}
	if zs != nil {
		zs.AccessRules = append(zs.AccessRules, rule)
	}
	return rule
}

// ZoneStateByName returns a snapshot pointer (under lock callers should use
// helper methods or Lock/Unlock) to the named zone.
func (f *Fake) ZoneByName(name string) *ZoneState {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, z := range f.Zones {
		if strings.EqualFold(z.Zone.Name, name) {
			return z
		}
	}
	return nil
}

// SnapshotRecords returns a copy of a zone's DNS records for race-free test assertions.
func (f *Fake) SnapshotRecords(zoneName string) []cloudflare.DNSRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, z := range f.Zones {
		if strings.EqualFold(z.Zone.Name, zoneName) || z.Zone.ID == zoneName {
			return append([]cloudflare.DNSRecord(nil), z.Records...)
		}
	}
	return nil
}

// SnapshotAccessRules returns a copy of a zone's IP Access Rules for race-free assertions.
func (f *Fake) SnapshotAccessRules(zoneName string) []cloudflare.AccessRule {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, z := range f.Zones {
		if strings.EqualFold(z.Zone.Name, zoneName) || z.Zone.ID == zoneName {
			return append([]cloudflare.AccessRule(nil), z.AccessRules...)
		}
	}
	return nil
}

// Lock and Unlock guard direct inspection or mutation of Fake fields in tests.
func (f *Fake) Lock()   { f.mu.Lock() }
func (f *Fake) Unlock() { f.mu.Unlock() }

func (f *Fake) zoneLocked(id string) *ZoneState {
	for _, z := range f.Zones {
		if z.Zone.ID == id {
			return z
		}
	}
	return nil
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func writeErr(w http.ResponseWriter, status, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"success":  false,
		"errors":   []map[string]any{{"code": code, "message": msg}},
		"messages": []any{},
		"result":   nil,
	})
}

func writeOK(w http.ResponseWriter, result any, info *cloudflare.ResultInfo) {
	w.Header().Set("Content-Type", "application/json")
	env := map[string]any{
		"success":  true,
		"errors":   []any{},
		"messages": []any{},
		"result":   result,
	}
	if info != nil {
		env["result_info"] = info
	}
	_ = json.NewEncoder(w).Encode(env)
}

func paginate[T any](items []T, r *http.Request, pageCap int) ([]T, *cloudflare.ResultInfo) {
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	if page <= 0 {
		page = 1
	}
	perPage, _ := strconv.Atoi(r.URL.Query().Get("per_page"))
	if perPage <= 0 {
		perPage = 50
	}
	if pageCap > 0 && perPage > pageCap {
		perPage = pageCap
	}
	total := len(items)
	totalPages := 1
	if total > 0 {
		totalPages = (total + perPage - 1) / perPage
	}
	start := (page - 1) * perPage
	var slice []T
	if start < total {
		end := min(start+perPage, total)
		slice = items[start:end]
	} else {
		slice = []T{}
	}
	return slice, &cloudflare.ResultInfo{
		Page:       page,
		PerPage:    perPage,
		Count:      len(slice),
		TotalCount: total,
		TotalPages: totalPages,
	}
}

func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()

	f.Calls = append(f.Calls, r.Method+" "+r.URL.Path)

	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") || strings.TrimPrefix(auth, "Bearer ") != f.ExpectedToken {
		writeErr(w, http.StatusUnauthorized, 1000, "Invalid API Token")
		return
	}
	if f.FailSubpath != "" && strings.Contains(r.URL.Path, f.FailSubpath) {
		writeErr(w, http.StatusInternalServerError, 10001, "Simulated internal error on "+r.URL.Path)
		return
	}
	if f.DeniedSubpath != "" && strings.Contains(r.URL.Path, f.DeniedSubpath) {
		writeErr(w, http.StatusForbidden, 9109, "Unauthorized to access requested resource")
		return
	}

	path := strings.TrimSuffix(r.URL.Path, "/")
	switch {
	case r.Method == http.MethodGet && path == "/user/tokens/verify":
		if f.AccountOnlyToken {
			writeErr(w, http.StatusUnauthorized, 1000, "Invalid API Token (Account-owned token cannot call /user/tokens/verify)")
			return
		}
		writeOK(w, map[string]any{"id": "tok_user_001", "status": f.TokenStatus}, nil)
		return

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/accounts/") && strings.HasSuffix(path, "/tokens/verify"):
		writeOK(w, map[string]any{"id": "tok_account_001", "status": f.TokenStatus}, nil)
		return

	case r.Method == http.MethodGet && path == "/zones":
		nameFilter := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("name")))
		var list []cloudflare.Zone
		for _, zs := range f.Zones {
			if nameFilter != "" && zs.Zone.Name != nameFilter {
				continue
			}
			list = append(list, zs.Zone)
		}
		slice, info := paginate(list, r, f.PageSize)
		writeOK(w, slice, info)
		return
	}

	if !strings.HasPrefix(path, "/zones/") {
		writeErr(w, http.StatusNotFound, 7003, "Could not route to "+path)
		return
	}
	rest := strings.TrimPrefix(path, "/zones/")
	zoneID, sub, _ := strings.Cut(rest, "/")
	zs := f.zoneLocked(zoneID)
	if zs == nil {
		writeErr(w, http.StatusNotFound, 7003, "Zone not found: "+zoneID)
		return
	}

	switch {
	case sub == "settings/ssl":
		f.serveSSLMode(w, r, zs, body)
	case sub == "settings/always_use_https":
		f.serveAlwaysHTTPS(w, r, zs, body)
	case sub == "settings/min_tls_version":
		f.serveMinTLS(w, r, zs, body)
	case sub == "ssl/universal/settings" && r.Method == http.MethodGet:
		writeOK(w, map[string]any{"enabled": zs.UniversalSSL}, nil)
	case sub == "purge_cache" && r.Method == http.MethodPost:
		f.servePurge(w, zs, body)
	case sub == "dns_records" || strings.HasPrefix(sub, "dns_records/"):
		f.serveDNS(w, r, zs, strings.TrimPrefix(sub, "dns_records"), body)
	case sub == "firewall/access_rules/rules" || strings.HasPrefix(sub, "firewall/access_rules/rules/"):
		f.serveAccessRules(w, r, zs, strings.TrimPrefix(sub, "firewall/access_rules/rules"), body)
	default:
		writeErr(w, http.StatusNotFound, 7003, "Unknown zone endpoint: "+sub)
	}
}

func (f *Fake) serveSSLMode(w http.ResponseWriter, r *http.Request, zs *ZoneState, body []byte) {
	switch r.Method {
	case http.MethodGet:
		writeOK(w, map[string]any{"id": "ssl", "value": zs.SSL}, nil)
	case http.MethodPatch:
		var in struct {
			Value string `json:"value"`
		}
		_ = json.Unmarshal(body, &in)
		switch in.Value {
		case "off", "flexible", "full", "strict":
			zs.SSL = in.Value
			writeOK(w, map[string]any{"id": "ssl", "value": zs.SSL}, nil)
		default:
			writeErr(w, http.StatusBadRequest, 1007, "Invalid value for zone setting ssl")
		}
	default:
		writeErr(w, http.StatusMethodNotAllowed, 7000, "Method not allowed")
	}
}

func (f *Fake) serveAlwaysHTTPS(w http.ResponseWriter, r *http.Request, zs *ZoneState, body []byte) {
	switch r.Method {
	case http.MethodGet:
		val := "off"
		if zs.AlwaysUseHTTPS {
			val = "on"
		}
		writeOK(w, map[string]any{"id": "always_use_https", "value": val}, nil)
	case http.MethodPatch:
		var in struct {
			Value string `json:"value"`
		}
		_ = json.Unmarshal(body, &in)
		switch in.Value {
		case "on", "off":
			zs.AlwaysUseHTTPS = in.Value == "on"
			writeOK(w, map[string]any{"id": "always_use_https", "value": in.Value}, nil)
		default:
			writeErr(w, http.StatusBadRequest, 1007, "Invalid value for always_use_https")
		}
	default:
		writeErr(w, http.StatusMethodNotAllowed, 7000, "Method not allowed")
	}
}

func (f *Fake) serveMinTLS(w http.ResponseWriter, r *http.Request, zs *ZoneState, body []byte) {
	switch r.Method {
	case http.MethodGet:
		writeOK(w, map[string]any{"id": "min_tls_version", "value": zs.MinTLSVersion}, nil)
	case http.MethodPatch:
		var in struct {
			Value string `json:"value"`
		}
		_ = json.Unmarshal(body, &in)
		switch in.Value {
		case "1.0", "1.1", "1.2", "1.3":
			zs.MinTLSVersion = in.Value
			writeOK(w, map[string]any{"id": "min_tls_version", "value": zs.MinTLSVersion}, nil)
		default:
			writeErr(w, http.StatusBadRequest, 1007, "Invalid value for min_tls_version")
		}
	default:
		writeErr(w, http.StatusMethodNotAllowed, 7000, "Method not allowed")
	}
}

func (f *Fake) servePurge(w http.ResponseWriter, zs *ZoneState, body []byte) {
	var in struct {
		PurgeEverything bool     `json:"purge_everything"`
		Files           []string `json:"files"`
		Prefixes        []string `json:"prefixes"`
		Hosts           []string `json:"hosts"`
		Tags            []string `json:"tags"`
	}
	if err := json.Unmarshal(body, &in); err != nil {
		writeErr(w, http.StatusBadRequest, 6007, "Malformed JSON")
		return
	}
	if (len(in.Prefixes) > 0 || len(in.Hosts) > 0 || len(in.Tags) > 0) && !f.Enterprise {
		writeErr(w, http.StatusForbidden, 1112, "Purge by prefix/host/tag is only available on Enterprise plans")
		return
	}
	if in.PurgeEverything {
		zs.PurgeCalls++
		zs.PurgedAll++
		writeOK(w, map[string]string{"id": zs.Zone.ID}, nil)
		return
	}
	if len(in.Files) == 0 || len(in.Files) > cloudflare.PurgeBatchSize {
		writeErr(w, http.StatusBadRequest, 1092, fmt.Sprintf("files array must contain 1..%d URLs, got %d", cloudflare.PurgeBatchSize, len(in.Files)))
		return
	}
	zs.PurgeCalls++
	zs.PurgedFiles = append(zs.PurgedFiles, in.Files...)
	writeOK(w, map[string]string{"id": zs.Zone.ID}, nil)
}

func dnsConflicts(existing []cloudflare.DNSRecord, candidate cloudflare.DNSRecord, ignoreID string) (int, string) {
	for _, r := range existing {
		if r.ID == ignoreID || !strings.EqualFold(r.Name, candidate.Name) {
			continue
		}
		if r.Type == candidate.Type && strings.EqualFold(strings.TrimSuffix(r.Content, "."), strings.TrimSuffix(candidate.Content, ".")) {
			return 81057, "Record already exists."
		}
		if candidate.Type == "CNAME" || r.Type == "CNAME" {
			return 81053, "An A, AAAA, or CNAME record with that host already exists."
		}
	}
	return 0, ""
}

func (f *Fake) serveDNS(w http.ResponseWriter, r *http.Request, zs *ZoneState, tail string, body []byte) {
	recID := strings.TrimPrefix(tail, "/")
	switch {
	case r.Method == http.MethodGet && recID == "":
		// Cloudflare API v4 omits Subdomain; test that client computes it!
		wire := make([]cloudflare.DNSRecord, len(zs.Records))
		for i, rec := range zs.Records {
			rec.Subdomain = ""
			wire[i] = rec
		}
		slice, info := paginate(wire, r, f.PageSize)
		writeOK(w, slice, info)

	case r.Method == http.MethodGet && recID != "":
		for _, rec := range zs.Records {
			if rec.ID == recID {
				out := rec
				out.Subdomain = ""
				writeOK(w, out, nil)
				return
			}
		}
		writeErr(w, http.StatusNotFound, 81044, "Record does not exist.")

	case r.Method == http.MethodPost && recID == "":
		var in cloudflare.DNSRecord
		if err := json.Unmarshal(body, &in); err != nil {
			writeErr(w, http.StatusBadRequest, 6007, "Malformed JSON")
			return
		}
		in.Type = strings.ToUpper(strings.TrimSpace(in.Type))
		in.Name = cloudflare.FQDN(in.Name, zs.Zone.Name)
		in.Proxiable = cloudflare.CanProxyType(in.Type)
		if in.Proxied && !in.Proxiable {
			writeErr(w, http.StatusBadRequest, 9004, "This record type cannot be proxied.")
			return
		}
		if in.Proxied && in.TTL != 1 && in.TTL != 0 {
			writeErr(w, http.StatusBadRequest, 9021, "Invalid TTL. Must be 1 (Auto) when proxied.")
			return
		}
		if in.Proxied || in.TTL <= 0 {
			in.TTL = 1
		}
		if code, msg := dnsConflicts(zs.Records, in, ""); code != 0 {
			writeErr(w, http.StatusBadRequest, code, msg)
			return
		}
		in.ID = f.genID("rec")
		in.ZoneID = zs.Zone.ID
		in.ZoneName = zs.Zone.Name
		in.ModifiedOn = time.Now().UTC().Format(time.RFC3339)
		zs.Records = append(zs.Records, in)
		writeOK(w, in, nil)

	case (r.Method == http.MethodPut || r.Method == http.MethodPatch) && recID != "":
		idx := -1
		for i := range zs.Records {
			if zs.Records[i].ID == recID {
				idx = i
				break
			}
		}
		if idx < 0 {
			writeErr(w, http.StatusNotFound, 81044, "Record does not exist.")
			return
		}
		cur := zs.Records[idx]
		var patch map[string]any
		if err := json.Unmarshal(body, &patch); err != nil {
			writeErr(w, http.StatusBadRequest, 6007, "Malformed JSON")
			return
		}
		if v, ok := patch["type"].(string); ok && v != "" {
			cur.Type = strings.ToUpper(strings.TrimSpace(v))
		}
		if v, ok := patch["name"].(string); ok && v != "" {
			cur.Name = cloudflare.FQDN(v, zs.Zone.Name)
		}
		if v, ok := patch["content"].(string); ok {
			cur.Content = strings.TrimSpace(v)
		}
		cur.Proxiable = cloudflare.CanProxyType(cur.Type)
		if v, ok := patch["proxied"].(bool); ok {
			cur.Proxied = v
		}
		if cur.Proxied && !cur.Proxiable {
			writeErr(w, http.StatusBadRequest, 9004, "This record type cannot be proxied.")
			return
		}
		if v, ok := patch["ttl"].(float64); ok {
			cur.TTL = int(v)
		}
		if cur.Proxied && cur.TTL != 1 {
			writeErr(w, http.StatusBadRequest, 9021, "Invalid TTL. Must be 1 (Auto) when proxied.")
			return
		}
		if cur.Proxied || cur.TTL <= 0 {
			cur.TTL = 1
		}
		if v, ok := patch["comment"].(string); ok {
			cur.Comment = v
		}
		if v, ok := patch["priority"].(float64); ok {
			p := int(v)
			cur.Priority = &p
		} else if cur.Type != "MX" && cur.Type != "SRV" {
			cur.Priority = nil
		}
		if code, msg := dnsConflicts(zs.Records, cur, cur.ID); code != 0 {
			writeErr(w, http.StatusBadRequest, code, msg)
			return
		}
		cur.ModifiedOn = time.Now().UTC().Format(time.RFC3339)
		zs.Records[idx] = cur
		writeOK(w, cur, nil)

	case r.Method == http.MethodDelete && recID != "":
		for i, rec := range zs.Records {
			if rec.ID == recID {
				zs.Records = append(zs.Records[:i], zs.Records[i+1:]...)
				writeOK(w, map[string]string{"id": recID}, nil)
				return
			}
		}
		writeErr(w, http.StatusNotFound, 81044, "Record does not exist.")

	default:
		writeErr(w, http.StatusMethodNotAllowed, 7000, "Method not allowed")
	}
}

func validFirewallTarget(target, val string) bool {
	switch target {
	case "ip":
		a, err := netip.ParseAddr(val)
		return err == nil && a.Is4()
	case "ip6":
		a, err := netip.ParseAddr(val)
		return err == nil && a.Is6() && !a.Is4In6()
	case "ip_range":
		p, err := netip.ParsePrefix(val)
		if err != nil {
			return false
		}
		if p.Addr().Is4() {
			return p.Bits() == 16 || p.Bits() == 24
		}
		return p.Bits() == 32 || p.Bits() == 48 || p.Bits() == 64
	case "asn", "country":
		return val != ""
	default:
		return false
	}
}

func (f *Fake) serveAccessRules(w http.ResponseWriter, r *http.Request, zs *ZoneState, tail string, body []byte) {
	ruleID := strings.TrimPrefix(tail, "/")
	switch {
	case r.Method == http.MethodGet && ruleID == "":
		slice, info := paginate(zs.AccessRules, r, f.PageSize)
		writeOK(w, slice, info)

	case r.Method == http.MethodPost && ruleID == "":
		var in struct {
			Mode          string                      `json:"mode"`
			Configuration cloudflare.AccessRuleConfig `json:"configuration"`
			Notes         string                      `json:"notes"`
		}
		if err := json.Unmarshal(body, &in); err != nil {
			writeErr(w, http.StatusBadRequest, 6007, "Malformed JSON")
			return
		}
		if !validFirewallTarget(in.Configuration.Target, in.Configuration.Value) {
			writeErr(w, http.StatusBadRequest, 10009, fmt.Sprintf("Invalid configuration target=%q value=%q", in.Configuration.Target, in.Configuration.Value))
			return
		}
		for _, existing := range zs.AccessRules {
			if existing.Configuration.Target == in.Configuration.Target && existing.Configuration.Value == in.Configuration.Value {
				writeErr(w, http.StatusBadRequest, 10009, "firewallaccessrules.api.duplicate_of_existing")
				return
			}
		}
		rule := cloudflare.AccessRule{
			ID:            f.genID("rule"),
			Mode:          in.Mode,
			Configuration: in.Configuration,
			Notes:         in.Notes,
			CreatedOn:     time.Now().UTC().Format(time.RFC3339),
		}
		zs.AccessRules = append(zs.AccessRules, rule)
		writeOK(w, rule, nil)

	case r.Method == http.MethodPatch && ruleID != "":
		for i := range zs.AccessRules {
			if zs.AccessRules[i].ID == ruleID {
				var in struct {
					Mode  string `json:"mode"`
					Notes string `json:"notes"`
				}
				_ = json.Unmarshal(body, &in)
				if in.Mode != "" {
					zs.AccessRules[i].Mode = in.Mode
				}
				zs.AccessRules[i].Notes = in.Notes
				writeOK(w, zs.AccessRules[i], nil)
				return
			}
		}
		writeErr(w, http.StatusNotFound, 10002, "Access rule not found")

	case r.Method == http.MethodDelete && ruleID != "":
		for i, rule := range zs.AccessRules {
			if rule.ID == ruleID {
				zs.AccessRules = append(zs.AccessRules[:i], zs.AccessRules[i+1:]...)
				writeOK(w, map[string]string{"id": ruleID}, nil)
				return
			}
		}
		writeErr(w, http.StatusNotFound, 10002, "Access rule not found")

	default:
		writeErr(w, http.StatusMethodNotAllowed, 7000, "Method not allowed")
	}
}
