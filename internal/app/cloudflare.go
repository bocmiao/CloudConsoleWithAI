package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/actions"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

const cloudflareTokenKey = "cloudflare/api_token"

// CloudflareSettings reports whether a Cloudflare API Token is configured.
// The raw token stays in Secrets and is never returned.
type CloudflareSettings struct {
	Configured bool   `json:"configured"`
	Token      string `json:"token"` // masked
}

// CFZoneBrief summarizes Cloudflare edge status on a DNSDomainView.
type CFZoneBrief struct {
	ID          string   `json:"id"`
	Status      string   `json:"status"`
	Paused      bool     `json:"paused"`
	Plan        string   `json:"plan,omitempty"`
	SSL         string   `json:"ssl,omitempty"`
	NameServers []string `json:"nameServers,omitempty"`
}

// CloudflareZoneView is the rich per-zone posture returned by /api/cloudflare/zones,
// AI chat tools, and MCP diagnostics.
type CloudflareZoneView struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Status         string   `json:"status"`
	Paused         bool     `json:"paused"`
	Type           string   `json:"type"`
	Plan           string   `json:"plan,omitempty"`
	NameServers    []string `json:"nameServers,omitempty"`
	SSL            string   `json:"ssl,omitempty"`
	AlwaysUseHTTPS bool     `json:"alwaysUseHttps"`
	MinTLSVersion  string   `json:"minTlsVersion,omitempty"`
	UniversalSSL   *bool    `json:"universalSsl,omitempty"`
	ProxiedRecords int      `json:"proxiedRecords"`
	TotalRecords   int      `json:"totalRecords"`
	SettingsError  string   `json:"settingsError,omitempty"`
}

// Cloudflare returns the current Cloudflare token configuration (masked).
func (a *App) Cloudflare() CloudflareSettings {
	tok, err := a.Secrets.Get(cloudflareTokenKey)
	if err != nil || strings.TrimSpace(tok) == "" {
		return CloudflareSettings{}
	}
	return CloudflareSettings{Configured: true, Token: mask(strings.TrimSpace(tok))}
}

// SaveCloudflare validates and stores a Cloudflare API Token.
func (a *App) SaveCloudflare(token string) (CloudflareSettings, error) {
	token = strings.TrimSpace(token)
	if len(token) < 20 || strings.ContainsAny(token, " \t\r\n") {
		return a.Cloudflare(), userErr("请填写有效的 Cloudflare API Token（在 Cloudflare 控制台 My Profile → API Tokens 创建，不是 Global API Key）")
	}
	if err := a.Secrets.Set(cloudflareTokenKey, token); err != nil {
		return a.Cloudflare(), err
	}
	a.PagesChanged()
	a.forgetCertificates()
	_ = a.Store.Audit("user", "settings.cloudflare", mask(token), "")
	return a.Cloudflare(), nil
}

// ClearCloudflare deletes the stored Cloudflare API Token.
func (a *App) ClearCloudflare() CloudflareSettings {
	_ = a.Secrets.Delete(cloudflareTokenKey)
	a.PagesChanged()
	a.forgetCertificates()
	_ = a.Store.Audit("user", "settings.cloudflare", "清除", "")
	return a.Cloudflare()
}

// cloudflareClient returns a configured Cloudflare API v4 client, or nil.
func (a *App) cloudflareClient() *cloudflare.Client {
	tok, err := a.Secrets.Get(cloudflareTokenKey)
	if err != nil || strings.TrimSpace(tok) == "" {
		return nil
	}
	c := cloudflare.New(tok)
	if a.CloudflareEndpoint != "" {
		c.Endpoint = a.CloudflareEndpoint
	}
	return c
}

func needCloudflare(a *App) (*cloudflare.Client, error) {
	c := a.cloudflareClient()
	if c == nil {
		return nil, userErr("请先在「设置 → Cloudflare」填写 API Token")
	}
	return c, nil
}

// TestCloudflare verifies the stored Cloudflare API Token (supporting both
// User and Account API Tokens) and counts accessible zones.
func (a *App) TestCloudflare(ctx context.Context) (string, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	ver, err := c.VerifyToken(ctx)
	if err != nil {
		return "", userErr("%v", err)
	}
	zones, err := c.Zones(ctx)
	if err != nil {
		return "", userErr("Token 有效（%s 模式），但读取站点列表失败：%v", ver.Mode, err)
	}
	modeLabel := map[string]string{"user": "用户 Token", "account": "账号 Token"}[ver.Mode]
	if modeLabel == "" {
		modeLabel = ver.Mode
	}
	return fmt.Sprintf("验证通过（%s），可管理 %d 个 Cloudflare 站点", modeLabel, len(zones)), nil
}

// CloudflareDNSItem is one sanitized DNS record returned by CloudflareDNSInspect.
type CloudflareDNSItem struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Subdomain  string `json:"subdomain"`
	Type       string `json:"type"`
	Content    string `json:"content"`
	Proxied    bool   `json:"proxied"`
	Proxiable  bool   `json:"proxiable"`
	TTL        int    `json:"ttl"`
	Priority   *int   `json:"priority,omitempty"`
	Comment    string `json:"comment,omitempty"`
	ModifiedOn string `json:"modifiedOn,omitempty"`
	ServerID   int64  `json:"serverId,omitempty"`
	ServerName string `json:"serverName,omitempty"`
}

// CloudflareDNSView summarizes a Cloudflare zone's DNS records and origin server links.
type CloudflareDNSView struct {
	ZoneID   string              `json:"zoneId"`
	ZoneName string              `json:"zoneName"`
	Status   string              `json:"status"`
	Count    int                 `json:"count"`
	Records  []CloudflareDNSItem `json:"records"`
}

// CloudflareWAFRuleView is one sanitized Cloudflare IP Access Rule.
type CloudflareWAFRuleView struct {
	ID        string `json:"id"`
	ZoneID    string `json:"zoneId"`
	ZoneName  string `json:"zoneName"`
	Mode      string `json:"mode"`
	Target    string `json:"target"`
	Value     string `json:"value"`
	Notes     string `json:"notes,omitempty"`
	MiaoPanel bool   `json:"miaoPanel"`
	CreatedOn string `json:"createdOn,omitempty"`
}

// CloudflareDNSInspect reads a Cloudflare zone's DNS records (with optional
// subdomain and onlyUnproxied filters) and correlates records to Miao Panel servers.
func (a *App) CloudflareDNSInspect(ctx context.Context, domain, subdomain string, onlyUnproxied bool) (CloudflareDNSView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return CloudflareDNSView{}, err
	}
	domain = strings.ToLower(strings.TrimSpace(domain))
	if domain == "" {
		return CloudflareDNSView{}, userErr("请提供要查询的域名 domain")
	}
	z, ok, err := c.ZoneByDomain(ctx, domain)
	if err != nil {
		return CloudflareDNSView{}, err
	}
	if !ok {
		return CloudflareDNSView{}, userErr("Cloudflare 账号里没有找到 %s 所在的站点", domain)
	}
	recs, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return CloudflareDNSView{}, err
	}
	servers, _ := a.Store.ListServers()
	serverByAddr := map[string]store.Server{}
	for _, sv := range servers {
		if h := strings.ToLower(strings.TrimSpace(sv.Host)); h != "" {
			serverByAddr[h] = sv
		}
	}
	wantSub := strings.ToLower(strings.TrimSpace(subdomain))
	items := make([]CloudflareDNSItem, 0, len(recs))
	for _, r := range recs {
		if wantSub != "" && !strings.EqualFold(r.Subdomain, wantSub) && !strings.EqualFold(r.Name, cloudflare.FQDN(wantSub, z.Name)) {
			continue
		}
		if onlyUnproxied && r.Proxied {
			continue
		}
		it := CloudflareDNSItem{
			ID:         r.ID,
			Name:       r.Name,
			Subdomain:  r.Subdomain,
			Type:       r.Type,
			Content:    r.Content,
			Proxied:    r.Proxied,
			Proxiable:  r.Proxiable || cloudflare.CanProxyType(r.Type),
			TTL:        r.TTL,
			Priority:   r.Priority,
			Comment:    r.Comment,
			ModifiedOn: r.ModifiedOn,
		}
		if sv, ok := serverByAddr[strings.ToLower(strings.TrimSpace(r.Content))]; ok {
			it.ServerID = sv.ID
			it.ServerName = sv.Name
		}
		items = append(items, it)
	}
	return CloudflareDNSView{
		ZoneID:   z.ID,
		ZoneName: z.Name,
		Status:   z.Status,
		Count:    len(items),
		Records:  items,
	}, nil
}

// CloudflareWAFRules lists IP Access Rules across one or all Cloudflare zones.
func (a *App) CloudflareWAFRules(ctx context.Context, domain, mode string) ([]CloudflareWAFRuleView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return nil, err
	}
	domain = strings.ToLower(strings.TrimSpace(domain))
	mode = strings.ToLower(strings.TrimSpace(mode))
	var zones []cloudflare.Zone
	if domain != "" {
		z, ok, err := c.ZoneByDomain(ctx, domain)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, userErr("Cloudflare 账号里没有找到 %s 所在的站点", domain)
		}
		zones = []cloudflare.Zone{z}
	} else {
		zones, err = c.Zones(ctx)
		if err != nil {
			return nil, err
		}
	}
	out := []CloudflareWAFRuleView{}
	for _, z := range zones {
		rules, err := c.AccessRules(ctx, z.ID)
		if err != nil {
			return nil, err
		}
		for _, r := range rules {
			if mode != "" && !strings.EqualFold(r.Mode, mode) {
				continue
			}
			out = append(out, CloudflareWAFRuleView{
				ID:        r.ID,
				ZoneID:    z.ID,
				ZoneName:  z.Name,
				Mode:      r.Mode,
				Target:    r.Configuration.Target,
				Value:     r.Configuration.Value,
				Notes:     r.Notes,
				MiaoPanel: strings.HasPrefix(strings.TrimSpace(r.Notes), actions.CFBlockNote),
				CreatedOn: r.CreatedOn,
			})
		}
	}
	return out, nil
}

// CloudflareZones returns enriched zone views (including SSL mode, Always Use
// HTTPS, Min TLS Version, and proxied/total DNS record counts).
func (a *App) CloudflareZones(ctx context.Context, domainFilter string) ([]CloudflareZoneView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return nil, err
	}
	zones, err := c.Zones(ctx)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domainFilter)), ".")
	var matched []cloudflare.Zone
	for _, z := range zones {
		zn := strings.ToLower(z.Name)
		if filter != "" && zn != filter && !strings.HasSuffix(filter, "."+zn) && !strings.HasSuffix(zn, "."+filter) {
			continue
		}
		matched = append(matched, z)
	}

	out := make([]CloudflareZoneView, len(matched))
	sem := make(chan struct{}, 6)
	var wg sync.WaitGroup
	for i, z := range matched {
		wg.Add(1)
		go func(i int, z cloudflare.Zone) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			v := CloudflareZoneView{
				ID:          z.ID,
				Name:        z.Name,
				Status:      z.Status,
				Paused:      z.Paused,
				Type:        z.Type,
				Plan:        z.Plan.Name,
				NameServers: z.NameServers,
			}
			var errs []string
			var subWG sync.WaitGroup
			var ssl cloudflare.SSLSettings
			var sslErr error
			var recs []cloudflare.DNSRecord
			var recErr error

			subWG.Add(2)
			go func() {
				defer subWG.Done()
				ssl, sslErr = c.ZoneSSLSettings(ctx, z.ID)
			}()
			go func() {
				defer subWG.Done()
				recs, recErr = c.RecordsForZone(ctx, z.ID, z.Name)
			}()
			subWG.Wait()

			if sslErr == nil {
				v.SSL = ssl.SSL
				v.AlwaysUseHTTPS = ssl.AlwaysUseHTTPS
				v.MinTLSVersion = ssl.MinTLSVersion
				v.UniversalSSL = ssl.UniversalSSL
			} else {
				errs = append(errs, sslErr.Error())
			}
			if recErr == nil {
				v.TotalRecords = len(recs)
				for _, r := range recs {
					if r.Proxied {
						v.ProxiedRecords++
					}
				}
			} else {
				errs = append(errs, recErr.Error())
			}
			if len(errs) > 0 {
				v.SettingsError = strings.Join(errs, "；")
			}
			out[i] = v
		}(i, z)
	}
	wg.Wait()
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// cfRead runs read-only Cloudflare API calls for the AI assistant and logs them.
func (a *App) cfRead(ctx context.Context, title string, run func(c *cloudflare.Client) (string, error)) (string, error) {
	c := a.cloudflareClient()
	if c == nil {
		return "", userErr("还没有配置 Cloudflare API Token，请让用户到「设置 → Cloudflare」填写")
	}
	e := a.startExec(store.ExecLog{
		ServerName: "Cloudflare",
		Adapter:    noServer,
		Origin:     originOf(ctx),
		Kind:       store.ExecRead,
		Title:      title,
		Via:        "Cloudflare 接口",
	})
	var cmds []string
	var mu sync.Mutex
	c.Trace = func(method, path string, body []byte) {
		line := method + " " + path
		if len(body) > 0 {
			line += " " + string(body)
		}
		mu.Lock()
		cmds = append(cmds, line)
		mu.Unlock()
	}
	out, err := run(c)
	mu.Lock()
	e.Commands = strings.Join(append([]string{"# 调用 Cloudflare API v4（只读查询，请求带 Bearer Token，密钥不记录）"}, cmds...), "\n")
	mu.Unlock()
	if err != nil {
		a.finishExec(&e, actions.StatusFailed, err.Error())
		return "", err
	}
	a.finishExec(&e, actions.StatusDone, out)
	return out, nil
}

// ---- Unified DNS Page Integration ----

func (a *App) cfDomains(ctx context.Context, c *cloudflare.Client, out *DNSDomainsView) {
	zones, err := c.Zones(ctx)
	if err != nil {
		out.CFError = err.Error()
		return
	}
	byName := map[string]int{}
	for i, d := range out.Domains {
		byName[strings.ToLower(d.Name)] = i
	}
	for _, z := range zones {
		brief := &CFZoneBrief{
			ID:          z.ID,
			Status:      z.Status,
			Paused:      z.Paused,
			Plan:        z.Plan.Name,
			NameServers: z.NameServers,
		}
		if ssl, err := c.ZoneSSLSettings(ctx, z.ID); err == nil {
			brief.SSL = ssl.SSL
		}
		var recCount uint64
		if recs, err := c.RecordsForZone(ctx, z.ID, z.Name); err == nil {
			recCount = uint64(len(recs))
		}
		if idx, exists := byName[strings.ToLower(z.Name)]; exists {
			out.Domains[idx].Cloudflare = brief
			continue
		}
		status := "ENABLE"
		if z.Paused {
			status = "PAUSE"
		}
		grade := z.Plan.Name
		if grade == "" {
			grade = "Free"
		}
		out.Domains = append(out.Domains, DNSDomainView{
			Name:       z.Name,
			Status:     status,
			DNSOK:      strings.EqualFold(z.Status, "active"),
			Grade:      grade,
			Records:    recCount,
			Provider:   "cloudflare",
			Cloudflare: brief,
		})
	}
}

func cfRecordView(r cloudflare.DNSRecord, zoneName string) DNSRecordView {
	sub := r.Subdomain
	if sub == "" {
		sub = cloudflare.Subdomain(r.Name, zoneName)
	}
	v := DNSRecordView{
		RID:       r.ID,
		Name:      sub,
		Full:      cloudflare.FQDN(sub, zoneName),
		Type:      r.Type,
		Value:     r.Content,
		Line:      "默认",
		TTL:       uint64(r.TTL),
		Enabled:   true,
		Remark:    r.Comment,
		UpdatedOn: r.ModifiedOn,
		Proxied:   r.Proxied,
		Proxiable: r.Proxiable || cloudflare.CanProxyType(r.Type),
	}
	if r.Priority != nil && *r.Priority > 0 {
		v.MX = uint64(*r.Priority)
	}
	return v
}

func (a *App) cfRecords(ctx context.Context, domain string) (DNSRecordsView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return DNSRecordsView{}, err
	}
	domain = strings.ToLower(strings.TrimSpace(domain))
	z, ok, err := c.ZoneByDomain(ctx, domain)
	if err != nil {
		return DNSRecordsView{}, err
	}
	if !ok {
		return DNSRecordsView{}, userErr("Cloudflare 里没有找到 %s 所在的站点", domain)
	}
	recs, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return DNSRecordsView{}, err
	}
	out := DNSRecordsView{
		Domain:   z.Name,
		Provider: "cloudflare",
		Records:  make([]DNSRecordView, 0, len(recs)),
		Pending:  []EOPendingView{},
	}
	for _, r := range recs {
		out.Records = append(out.Records, cfRecordView(r, z.Name))
	}
	sort.SliceStable(out.Records, func(i, j int) bool {
		x, y := out.Records[i], out.Records[j]
		if (x.Name == "@") != (y.Name == "@") {
			return x.Name == "@"
		}
		if x.Name != y.Name {
			return x.Name < y.Name
		}
		return x.Type < y.Type
	})
	return out, nil
}

func (a *App) cfLookup(ctx context.Context, c *cloudflare.Client, z cloudflare.Zone, id string) (cloudflare.DNSRecord, error) {
	recs, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return cloudflare.DNSRecord{}, err
	}
	for _, r := range recs {
		if r.ID == id {
			return r, nil
		}
	}
	return cloudflare.DNSRecord{}, userErr("找不到这条 Cloudflare 记录，可能已经在别处修改或删除了，请刷新")
}

func (a *App) proposeCFDNS(ctx context.Context, req DNSRequest) (PlanView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return PlanView{}, err
	}
	req.Domain = strings.ToLower(strings.TrimSpace(req.Domain))
	req.Sub = strings.ToLower(strings.TrimSpace(req.Sub))
	req.Value = strings.TrimSpace(req.Value)
	if req.Sub == "" {
		req.Sub = "@"
	}
	if req.Domain == "" {
		return PlanView{}, userErr("请选择域名")
	}
	z, ok, err := c.ZoneByDomain(ctx, req.Domain)
	if err != nil {
		return PlanView{}, err
	}
	if !ok {
		return PlanView{}, userErr("Cloudflare 账号里没有 %s 所在的站点", req.Domain)
	}
	name := cloudflare.FQDN(req.Sub, z.Name)
	proxiedVal := ""
	if req.Proxied != nil {
		if *req.Proxied {
			proxiedVal = "on"
		} else {
			proxiedVal = "off"
		}
	}

	var title, reason string
	var step core.Step

	switch req.Op {
	case "add", "modify":
		req.Type = strings.ToUpper(req.Type)
		if err := actions.CheckRecord(req.Type, req.Value); err != nil {
			return PlanView{}, userErr("%v", err)
		}
		if req.Type == "MX" && req.MX <= 0 {
			req.MX = 10
		}
		params := map[string]any{
			"domain":    z.Name,
			"subdomain": req.Sub,
			"type":      req.Type,
			"value":     req.Value,
		}
		if proxiedVal != "" {
			params["proxied"] = proxiedVal
		}
		if req.TTL > 0 && proxiedVal != "on" {
			params["ttl"] = req.TTL
		}
		if req.Type == "MX" {
			params["mx"] = req.MX
		}
		if req.Remark != "" {
			params["remark"] = req.Remark
		}
		nowText := recordText(req.Type, req.Value, req.MX)
		if req.Op == "add" {
			title = "添加 Cloudflare 解析：" + name
			reason = fmt.Sprintf("在 Cloudflare 站点 %s 添加 %s 的 %s 记录。可以一键撤销。", z.Name, name, nowText)
			step = core.Step{
				Capability: "cf.dns.record.add",
				Summary:    fmt.Sprintf("添加 %s 的 %s 记录", name, nowText),
				Params:     params,
			}
			break
		}
		orig, err := a.cfLookup(ctx, c, z, req.RID)
		if err != nil {
			return PlanView{}, err
		}
		params["record_id"] = orig.ID
		if req.Remark == "" && orig.Comment != "" {
			params["clear_remark"] = "yes"
		}
		origPrio := 0
		if orig.Priority != nil {
			origPrio = *orig.Priority
		}
		beforeText := recordText(orig.Type, orig.Content, origPrio)
		title = "修改 Cloudflare 解析：" + name
		reason = fmt.Sprintf("把 %s 的 %s 改为 %s。可以一键撤销。", orig.Name, beforeText, nowText)
		step = core.Step{
			Capability: "cf.dns.record.modify",
			Summary:    fmt.Sprintf("把 %s 的 %s 改为 %s", orig.Name, beforeText, nowText),
			Params:     params,
		}

	case "delete":
		orig, err := a.cfLookup(ctx, c, z, req.RID)
		if err != nil {
			return PlanView{}, err
		}
		origPrio := 0
		if orig.Priority != nil {
			origPrio = *orig.Priority
		}
		text := recordText(orig.Type, orig.Content, origPrio)
		title = "删除 Cloudflare 解析：" + orig.Name
		reason = fmt.Sprintf("删除 Cloudflare 站点 %s 中 %s 的 %s。可以一键恢复。", z.Name, orig.Name, text)
		step = core.Step{
			Capability: "cf.dns.record.delete",
			Summary:    fmt.Sprintf("删除 %s 的 %s", orig.Name, text),
			Params:     map[string]any{"domain": z.Name, "record_id": orig.ID},
		}

	case "proxy":
		wantOn := req.Proxied != nil && *req.Proxied
		if req.Proxied == nil {
			wantOn = strings.EqualFold(req.Status, "enable") || strings.EqualFold(req.Status, "on")
		}
		mode := map[bool]string{true: "on", false: "off"}[wantOn]
		label := map[bool]string{true: "开启橙云代理", false: "改为灰云直连"}[wantOn]
		params := map[string]any{"domain": z.Name, "proxied": mode}
		targetLabel := name
		if req.RID != "" {
			orig, err := a.cfLookup(ctx, c, z, req.RID)
			if err != nil {
				return PlanView{}, err
			}
			params["record_id"] = orig.ID
			targetLabel = orig.Name
		} else {
			params["subdomain"] = req.Sub
		}
		title = label + "：" + targetLabel
		reason = fmt.Sprintf("为 %s %s。开启橙云可隐藏源站 IP 并启用 Cloudflare CDN 与 WAF；改为灰云后直接暴露源站地址。可以一键撤销。", targetLabel, label)
		step = core.Step{
			Capability: "cf.dns.proxy.set",
			Summary:    fmt.Sprintf("%s %s", targetLabel, label),
			Params:     params,
		}

	case "quick":
		if req.EdgeOne {
			return PlanView{}, userErr("Cloudflare 托管的域名请直接使用 Cloudflare 橙云代理（proxied），无需在这里接入 EdgeOne")
		}
		value, via := req.Value, ""
		switch req.Target {
		case "server":
			sv, err := a.Store.GetServer(req.ServerID)
			if err != nil {
				return PlanView{}, userErr("找不到这台服务器")
			}
			value, via = sv.Host, "服务器 "+sv.Name+"（"+sv.Host+"）"
			if !publicIP(value) {
				return PlanView{}, userErr("服务器 %s 的地址 %s 是内网地址，公网无法访问", sv.Name, value)
			}
		case "ip":
			if net.ParseIP(value) == nil {
				return PlanView{}, userErr("%q 不是有效的 IP 地址", value)
			}
			via = value
		case "host":
			value = strings.ToLower(strings.TrimSuffix(value, "."))
			if err := actions.CheckRecord("CNAME", value); err != nil {
				return PlanView{}, userErr("%q 不是域名", value)
			}
			via = value
		default:
			return PlanView{}, userErr("请选择要解析到哪里")
		}
		if strings.EqualFold(name, value) {
			return PlanView{}, userErr("不能解析到它自己")
		}
		typ := targetType(value)
		params := map[string]any{
			"domain":    z.Name,
			"subdomain": req.Sub,
			"type":      typ,
			"value":     value,
		}
		if proxiedVal != "" {
			params["proxied"] = proxiedVal
		}
		title = "解析 " + name + " → " + via
		reason = fmt.Sprintf("在 Cloudflare 把 %s 解析到 %s（%s %s）。原来的同主机名 A/AAAA/CNAME 记录会被原地替换，可以一键撤销。", name, via, typ, value)
		step = core.Step{
			Capability: "cf.dns.record.set",
			Summary:    fmt.Sprintf("把 %s 解析到 %s %s", name, typ, value),
			Params:     params,
		}

	default:
		return PlanView{}, userErr("Cloudflare 域名不支持这个操作（%s）", req.Op)
	}

	if _, err := actions.Resolve(step.Capability, step.Params, noServer); err != nil {
		return PlanView{}, userErr("%v", err)
	}
	p, _, err := a.proposePlan(ctx, "user", 0, title, reason, []core.Step{step})
	if err != nil {
		return PlanView{}, err
	}
	return a.Plan(p.ID)
}

// ---- Unified Certificates & Blocked IPs Integration ----

func (a *App) cfCerts(ctx context.Context, c *cloudflare.Client) ([]CertEntry, string) {
	zones, err := c.Zones(ctx)
	if err != nil {
		return nil, "Cloudflare：" + err.Error()
	}
	var out []CertEntry
	for _, z := range zones {
		if z.Paused || (!strings.EqualFold(z.Status, "active") && !strings.EqualFold(z.Status, "pending")) {
			continue
		}
		ssl, err := c.ZoneSSLSettings(ctx, z.ID)
		if err != nil {
			return out, "Cloudflare（" + z.Name + "）：" + err.Error()
		}
		recs, err := c.RecordsForZone(ctx, z.ID, z.Name)
		if err != nil {
			return out, "Cloudflare（" + z.Name + "）：" + err.Error()
		}
		var proxiedHosts []string
		seen := map[string]bool{}
		for _, r := range recs {
			if r.Proxied && !seen[strings.ToLower(r.Name)] {
				seen[strings.ToLower(r.Name)] = true
				proxiedHosts = append(proxiedHosts, strings.ToLower(r.Name))
			}
		}
		if len(proxiedHosts) == 0 {
			continue
		}
		sort.Strings(proxiedHosts)
		where := fmt.Sprintf("Cloudflare 边缘（站点 %s，SSL 模式 %s）", z.Name, orDash(ssl.SSL))
		if ssl.SSL == "off" || (ssl.UniversalSSL != nil && !*ssl.UniversalSSL) {
			out = append(out, CertEntry{
				Domain: z.Name,
				Names:  proxiedHosts,
				Source: "cloudflare",
				Where:  where,
				Level:  "crit",
				Status: "Cloudflare 边缘未开启 HTTPS（SSL 模式 off 或 Universal SSL 已关闭）",
				Renew:  "—",
			})
			continue
		}
		level, status := "ok", "Cloudflare Universal SSL 边缘证书生效中（SSL 模式 "+ssl.SSL+"）"
		if ssl.SSL == "flexible" {
			level = "warn"
			status = "边缘 HTTPS 已开启，但 SSL 模式为 flexible（明文 HTTP 回源，存在重定向循环或窃听风险）"
		}
		out = append(out, CertEntry{
			Domain:    z.Name,
			Names:     proxiedHosts,
			Source:    "cloudflare",
			Where:     where,
			Issuer:    "Cloudflare Universal SSL",
			AutoRenew: true,
			Renew:     "Cloudflare 自动续签",
			Level:     level,
			Status:    status,
		})
	}
	return out, ""
}

func (a *App) cfBlockedZones(ctx context.Context, c *cloudflare.Client) ([]BlockedZone, error) {
	zones, err := c.Zones(ctx)
	if err != nil {
		return nil, err
	}
	var out []BlockedZone
	for _, z := range zones {
		rules, err := c.AccessRules(ctx, z.ID)
		if err != nil {
			return nil, fmt.Errorf("读取 Cloudflare 站点 %s 的访问控制规则失败：%w", z.Name, err)
		}
		if ips := actions.CFBlockedIPs(rules); len(ips) > 0 {
			out = append(out, BlockedZone{Zone: z.Name, IPs: ips})
		}
	}
	return out, nil
}

// ---- AI Assistant Read-Only Tools ----

func (a *App) toolCloudflareZones(ctx context.Context, raw json.RawMessage) (string, error) {
	var arg struct {
		Domain string `json:"domain"`
	}
	if err := parseArgs(raw, &arg); err != nil {
		return "", err
	}
	title := "查询 Cloudflare 站点列表"
	if strings.TrimSpace(arg.Domain) != "" {
		title = "查询 Cloudflare 站点：" + strings.TrimSpace(arg.Domain)
	}
	return a.cfRead(ctx, title, func(_ *cloudflare.Client) (string, error) {
		list, err := a.CloudflareZones(ctx, arg.Domain)
		if err != nil {
			return "", err
		}
		if len(list) == 0 {
			return "Cloudflare 账号下没有匹配的站点。", nil
		}
		var b strings.Builder
		for _, z := range list {
			fmt.Fprintf(&b, "站点 %s（id=%s）状态=%s 套餐=%s 接入=%s 已暂停=%v SSL模式=%s 始终HTTPS=%s 最低TLS=%s 代理记录=%d/%d NS=%s",
				z.Name, z.ID, z.Status, orDash(z.Plan), z.Type, z.Paused, orDash(z.SSL),
				yesNoText(z.AlwaysUseHTTPS), orDash(z.MinTLSVersion), z.ProxiedRecords, z.TotalRecords,
				orDash(strings.Join(z.NameServers, ",")))
			if z.SettingsError != "" {
				fmt.Fprintf(&b, "（设置读取提示：%s）", z.SettingsError)
			}
			b.WriteString("\n")
		}
		return b.String(), nil
	})
}

func (a *App) toolCloudflareDNS(ctx context.Context, raw json.RawMessage) (string, error) {
	var arg struct {
		Domain        string `json:"domain"`
		Subdomain     string `json:"subdomain"`
		OnlyUnproxied bool   `json:"only_unproxied"`
	}
	if err := parseArgs(raw, &arg); err != nil {
		return "", err
	}
	domain := strings.ToLower(strings.TrimSpace(arg.Domain))
	if domain == "" {
		return a.toolCloudflareZones(ctx, json.RawMessage(`{}`))
	}
	title := "查询 Cloudflare DNS：" + domain
	if arg.Subdomain != "" {
		title += "（" + arg.Subdomain + "）"
	}
	return a.cfRead(ctx, title, func(c *cloudflare.Client) (string, error) {
		z, ok, err := c.ZoneByDomain(ctx, domain)
		if err != nil {
			return "", err
		}
		if !ok {
			return fmt.Sprintf("Cloudflare 里没有找到 %s 所在的站点。", domain), nil
		}
		recs, err := c.RecordsForZone(ctx, z.ID, z.Name)
		if err != nil {
			return "", err
		}
		servers, _ := a.Store.ListServers()
		serverByIP := map[string]store.Server{}
		for _, sv := range servers {
			serverByIP[strings.ToLower(strings.TrimSpace(sv.Host))] = sv
		}
		wantSub := strings.ToLower(strings.TrimSpace(arg.Subdomain))
		var b strings.Builder
		fmt.Fprintf(&b, "Cloudflare 站点 %s（%s）的 DNS 记录：\n", z.Name, z.ID)
		shown := 0
		for _, r := range recs {
			if wantSub != "" && !strings.EqualFold(r.Subdomain, wantSub) && !strings.EqualFold(r.Name, cloudflare.FQDN(wantSub, z.Name)) {
				continue
			}
			if arg.OnlyUnproxied && r.Proxied {
				continue
			}
			shown++
			cloud := "灰云直连(proxied=false)"
			if r.Proxied {
				cloud = "橙云代理(proxied=true)"
			}
			ttlText := fmt.Sprintf("%d", r.TTL)
			if r.TTL == 1 {
				ttlText = "1(自动)"
			}
			fmt.Fprintf(&b, "- id=%s %s（主机记录 %s）%s %s %s TTL=%s", r.ID, r.Name, r.Subdomain, r.Type, r.Content, cloud, ttlText)
			if r.Priority != nil && r.Type == "MX" {
				fmt.Fprintf(&b, " MX优先级=%d", *r.Priority)
			}
			if sv, ok := serverByIP[strings.ToLower(r.Content)]; ok {
				fmt.Fprintf(&b, " → Miao Panel 服务器#%d(%s)", sv.ID, sv.Name)
			}
			if r.Comment != "" {
				fmt.Fprintf(&b, " 备注=%s", r.Comment)
			}
			b.WriteString("\n")
		}
		if shown == 0 {
			b.WriteString("没有匹配的解析记录。\n")
		}
		return b.String(), nil
	})
}

func (a *App) toolCloudflareSecurity(ctx context.Context, raw json.RawMessage) (string, error) {
	var arg struct {
		Domain string `json:"domain"`
		Mode   string `json:"mode"`
	}
	if err := parseArgs(raw, &arg); err != nil {
		return "", err
	}
	domain := strings.ToLower(strings.TrimSpace(arg.Domain))
	modeFilter := strings.ToLower(strings.TrimSpace(arg.Mode))
	title := "查询 Cloudflare WAF 访问控制规则"
	if domain != "" {
		title += "：" + domain
	}
	return a.cfRead(ctx, title, func(c *cloudflare.Client) (string, error) {
		var zones []cloudflare.Zone
		if domain != "" {
			z, ok, err := c.ZoneByDomain(ctx, domain)
			if err != nil {
				return "", err
			}
			if !ok {
				return fmt.Sprintf("Cloudflare 里没有找到 %s 所在的站点。", domain), nil
			}
			zones = []cloudflare.Zone{z}
		} else {
			var err error
			zones, err = c.Zones(ctx)
			if err != nil {
				return "", err
			}
		}
		var b strings.Builder
		total := 0
		for _, z := range zones {
			rules, err := c.AccessRules(ctx, z.ID)
			if err != nil {
				return "", err
			}
			for _, r := range rules {
				if modeFilter != "" && !strings.EqualFold(r.Mode, modeFilter) {
					continue
				}
				total++
				mine := ""
				if strings.HasPrefix(strings.TrimSpace(r.Notes), actions.CFBlockNote) {
					mine = " [Miao Panel 管理]"
				}
				fmt.Fprintf(&b, "- [%s] id=%s 动作=%s 目标=%s:%s 备注=%s%s\n",
					z.Name, r.ID, r.Mode, r.Configuration.Target, r.Configuration.Value, orDash(r.Notes), mine)
			}
		}
		if total == 0 {
			return "没有匹配的 Cloudflare IP 访问控制规则。封禁或挑战 IP 可用 cf.ip.block，解封可用 cf.ip.unblock。", nil
		}
		return b.String(), nil
	})
}

func (a *App) toolAuditCrossCloud(ctx context.Context, raw json.RawMessage) (string, error) {
	var arg struct {
		Domain       string `json:"domain"`
		OnlyProblems bool   `json:"only_problems"`
	}
	if err := parseArgs(raw, &arg); err != nil {
		return "", err
	}
	rep, err := a.AuditCrossCloud(ctx, arg.Domain)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "跨云 SSL / DNS / WAF / Real-IP 联合巡检（时间 %s，检查站点 %d 个，源站服务器 %d 台）：严重 %d 项，警告 %d 项，提示 %d 项\n",
		rep.CheckedAt, rep.ZonesChecked, rep.ServersChecked, rep.Summary.Crit, rep.Summary.Warn, rep.Summary.Info)
	shown := 0
	for _, fd := range rep.Findings {
		if arg.OnlyProblems && fd.Severity == "info" {
			continue
		}
		shown++
		fmt.Fprintf(&b, "\n[%s] %s（域名 %s，来源 %s", strings.ToUpper(fd.Severity), fd.Code, fd.Domain, fd.Provider)
		if fd.ServerID > 0 {
			fmt.Fprintf(&b, "，服务器 #%d %s", fd.ServerID, fd.ServerName)
		}
		fmt.Fprintf(&b, "）\n标题：%s\n详情：%s\n", fd.Title, fd.Detail)
		if len(fd.Evidence) > 0 {
			ev, _ := json.Marshal(fd.Evidence)
			fmt.Fprintf(&b, "证据：%s\n", string(ev))
		}
		for _, rem := range fd.Remediations {
			p, _ := json.Marshal(rem.Params)
			fmt.Fprintf(&b, "建议操作：%s（server_id=%d）%s 参数=%s\n", rem.Capability, rem.ServerID, rem.Summary, string(p))
		}
	}
	if shown == 0 {
		b.WriteString("未发现跨云配置隐患。\n")
	}
	for _, n := range rep.Notes {
		fmt.Fprintf(&b, "提示：%s\n", n)
	}
	return b.String(), nil
}

// CloudflarePlanRequest asks to propose a checklist for a Cloudflare zone action
// (SSL/TLS mode switch, Always Use HTTPS toggle, or edge cache purge).
type CloudflarePlanRequest struct {
	Op       string   `json:"op"` // ssl_mode, always_https, cache_purge
	Domain   string   `json:"domain"`
	Mode     string   `json:"mode,omitempty"`     // off, flexible, full, strict
	Enabled  *bool    `json:"enabled,omitempty"`  // always_https
	PurgeAll bool     `json:"purgeAll,omitempty"` // cache_purge
	Targets  []string `json:"targets,omitempty"`  // cache_purge URLs or relative paths
}

var cfSSLModeNames = map[string]string{
	"strict":   "Full (Strict) 严格加密",
	"full":     "Full 完全加密",
	"flexible": "Flexible 灵活（明文 HTTP 回源）",
	"off":      "Off 关闭加密",
}

// ProposeCloudflare builds a human-reviewed checklist plan for a Cloudflare zone action.
func (a *App) ProposeCloudflare(ctx context.Context, req CloudflarePlanRequest) (PlanView, error) {
	c, err := needCloudflare(a)
	if err != nil {
		return PlanView{}, err
	}
	domain := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(req.Domain)), ".")
	if domain == "" {
		return PlanView{}, userErr("请选择 Cloudflare 站点域名")
	}
	z, ok, err := c.ZoneByDomain(ctx, domain)
	if err != nil {
		return PlanView{}, err
	}
	if !ok {
		return PlanView{}, userErr("Cloudflare 账号里没有找到 %s 所在的站点", domain)
	}

	var title, reason string
	var step core.Step

	switch req.Op {
	case "ssl_mode":
		mode := strings.ToLower(strings.TrimSpace(req.Mode))
		modeLabel, valid := cfSSLModeNames[mode]
		if !valid {
			return PlanView{}, userErr("未知的 Cloudflare SSL/TLS 模式：%s（可选 strict、full、flexible、off）", req.Mode)
		}
		title = fmt.Sprintf("切换 Cloudflare SSL 模式：%s → %s", z.Name, modeLabel)
		switch mode {
		case "strict":
			reason = fmt.Sprintf("把站点 %s 的 SSL/TLS 模式切换为 Full (Strict) 严格加密：Cloudflare 与源站之间全程 TLS 加密，并严格校验源站证书的有效期与域名。执行前请确认源站已配置有效证书，否则会触发 Error 525/526。可以一键撤销。", z.Name)
		case "full":
			reason = fmt.Sprintf("把站点 %s 的 SSL/TLS 模式切换为 Full 完全加密：Cloudflare 通过 HTTPS:443 回源，但不强制校验证书颁发机构（兼容自签证书）。可以一键撤销。", z.Name)
		case "flexible":
			reason = fmt.Sprintf("把站点 %s 的 SSL/TLS 模式切换为 Flexible：访客到 Cloudflare 走 HTTPS，但回源走明文 HTTP:80。注意：如果源站开启了强制跳转 HTTPS，会立即触发无限重定向循环！可以一键撤销。", z.Name)
		case "off":
			reason = fmt.Sprintf("关闭站点 %s 的 Cloudflare SSL/TLS 加密，所有 HTTPS 访问将不可用。高风险操作，可以一键撤销。", z.Name)
		}
		step = core.Step{
			Capability: "cf.ssl.mode.set",
			Summary:    fmt.Sprintf("将 Cloudflare 站点 %s 的 SSL/TLS 模式设为 %s", z.Name, modeLabel),
			Params:     map[string]any{"domain": z.Name, "mode": mode},
		}

	case "always_https":
		wantOn := req.Enabled == nil || *req.Enabled
		val := map[bool]string{true: "on", false: "off"}[wantOn]
		verb := map[bool]string{true: "开启", false: "关闭"}[wantOn]
		title = fmt.Sprintf("%s始终使用 HTTPS：%s", verb, z.Name)
		reason = fmt.Sprintf("在 Cloudflare 边缘为站点 %s %s「始终使用 HTTPS」（http:// 自动 301 跳转 https://）。可以一键撤销。", z.Name, verb)
		step = core.Step{
			Capability: "cf.https.always.set",
			Summary:    fmt.Sprintf("%s Cloudflare 站点 %s 的「始终使用 HTTPS」", verb, z.Name),
			Params:     map[string]any{"domain": z.Name, "enabled": val},
		}

	case "cache_purge":
		if req.PurgeAll {
			title = "清理全站缓存：" + z.Name
			reason = fmt.Sprintf("清理 Cloudflare 站点 %s 下所有静态资源缓存，节点下次收到访问时会重新回源拉取最新内容。短时间内源站回源请求会上升，不中断访问。", z.Name)
			step = core.Step{
				Capability: "cf.cache.purge",
				Summary:    fmt.Sprintf("清理 Cloudflare 站点 %s 的全部边缘缓存", z.Name),
				Params:     map[string]any{"domain": z.Name, "type": "all"},
			}
			break
		}
		var urls []string
		for _, raw := range req.Targets {
			u := strings.TrimSpace(raw)
			if u == "" {
				continue
			}
			if strings.HasPrefix(u, "/") {
				u = "https://" + domain + u
			} else if !strings.HasPrefix(strings.ToLower(u), "http://") && !strings.HasPrefix(strings.ToLower(u), "https://") {
				u = "https://" + u
			}
			urls = append(urls, u)
		}
		if len(urls) == 0 {
			return PlanView{}, userErr("请填写至少一个要刷新的网址或路径（例如 /style.css），或者选择清理全站缓存")
		}
		title = fmt.Sprintf("刷新 Cloudflare 缓存：%s（%d 条）", z.Name, len(urls))
		reason = fmt.Sprintf("刷新 Cloudflare 站点 %s 下指定的 %d 个网址缓存，全球节点几十秒内生效，不中断访问。", z.Name, len(urls))
		step = core.Step{
			Capability: "cf.cache.purge",
			Summary:    fmt.Sprintf("刷新 %s 的 %d 个网址缓存", z.Name, len(urls)),
			Params:     map[string]any{"domain": z.Name, "type": "url", "targets": strings.Join(urls, "\n")},
		}

	default:
		return PlanView{}, userErr("不支持的 Cloudflare 操作：%s", req.Op)
	}

	if _, err := actions.Resolve(step.Capability, step.Params, noServer); err != nil {
		return PlanView{}, userErr("%v", err)
	}
	p, _, err := a.proposePlan(ctx, "user", 0, title, reason, []core.Step{step})
	if err != nil {
		return PlanView{}, err
	}
	return a.Plan(p.ID)
}
