package app

import (
	"context"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/actions"
	"github.com/bocmiao/CloudConsoleWithAI/internal/aliyun"
	"github.com/bocmiao/CloudConsoleWithAI/internal/btpanel"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
	"github.com/bocmiao/CloudConsoleWithAI/internal/onepanel"
	"github.com/bocmiao/CloudConsoleWithAI/internal/profile"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
	"github.com/bocmiao/CloudConsoleWithAI/internal/tencent"
)

// Audit rule codes emitted by AuditCrossCloud.
const (
	AuditCFFlexibleRedirectLoop = "CF_FLEXIBLE_REDIRECT_LOOP"
	AuditCFFlexibleFakeHTTPS    = "CF_FLEXIBLE_FAKE_HTTPS"
	AuditCFStrictOriginCertBad  = "CF_STRICT_ORIGIN_CERT_INVALID"
	AuditCFSSLOff               = "CF_SSL_OFF"
	AuditDNSOriginIPLeak        = "DNS_ORIGIN_IP_LEAK"
	AuditRealIPMissingOrSpoof   = "REALIP_MISSING_OR_SPOOFABLE"
	AuditOriginPortBlockedByFW  = "ORIGIN_PORT_BLOCKED_BY_CLOUD_FW"
)

// AuditRemediation describes a ready-to-propose Miao Panel capability step.
type AuditRemediation struct {
	Capability string         `json:"capability"`
	ServerID   int64          `json:"serverId,omitempty"`
	Summary    string         `json:"summary"`
	Params     map[string]any `json:"params,omitempty"`
}

// CrossCloudFinding is one deterministic cross-layer posture finding.
type CrossCloudFinding struct {
	Code         string             `json:"code"`
	Severity     string             `json:"severity"` // crit, warn, info
	Domain       string             `json:"domain"`
	Zone         string             `json:"zone,omitempty"`
	Provider     string             `json:"provider"` // cloudflare, edgeone, dnspod, alidns, multi
	ServerID     int64              `json:"serverId,omitempty"`
	ServerName   string             `json:"serverName,omitempty"`
	Title        string             `json:"title"`
	Detail       string             `json:"detail"`
	Evidence     map[string]any     `json:"evidence"`
	Remediations []AuditRemediation `json:"remediations,omitempty"`
}

// AuditSummary aggregates finding counts by severity.
type AuditSummary struct {
	Total int `json:"total"`
	Crit  int `json:"crit"`
	Warn  int `json:"warn"`
	Info  int `json:"info"`
}

// CrossCloudAuditReport is returned by AuditCrossCloud.
type CrossCloudAuditReport struct {
	CheckedAt      string              `json:"checkedAt"`
	DomainFilter   string              `json:"domainFilter,omitempty"`
	Providers      map[string]bool     `json:"providers"`
	ZonesChecked   int                 `json:"zonesChecked"`
	ServersChecked int                 `json:"serversChecked"`
	Summary        AuditSummary        `json:"summary"`
	Findings       []CrossCloudFinding `json:"findings"`
	Notes          []string            `json:"notes,omitempty"`
}

type originSiteAudit struct {
	Panel        string
	Primary      string
	Domains      []string
	HTTPSEnabled bool
	HTTPMode     string // HTTPAlso, HTTPToHTTPS, HTTPSOnly
	CertDomain   string
	CertNames    []string
	CertDays     *int
	Uncovered    []string
	Conf         string
	ForcesHTTPS  bool
	ForceReason  string
}

func (s originSiteAudit) matchesHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	if strings.EqualFold(s.Primary, host) || certCovers([]string{s.Primary}, host) {
		return true
	}
	for _, d := range s.Domains {
		if strings.EqualFold(d, host) || certCovers([]string{d}, host) {
			return true
		}
	}
	return false
}

func (s originSiteAudit) validCertFor(host string) (ok bool, reason string) {
	if !s.HTTPSEnabled {
		return false, "源站网站未开启 HTTPS（443 端口无 TLS 证书）"
	}
	if s.CertDays != nil && *s.CertDays < 0 {
		return false, fmt.Sprintf("源站证书已过期 %d 天", -*s.CertDays)
	}
	if containsFold(s.Uncovered, host) || (len(s.CertNames) > 0 && !certCovers(s.CertNames, host)) {
		return false, fmt.Sprintf("源站证书域名（%s）未覆盖 %s", strings.Join(s.CertNames, ","), host)
	}
	return true, ""
}

type originServerAudit struct {
	Server           store.Server
	Addrs            []string
	RealIPSince      string
	WebConfRaw       string
	NginxForcesHTTPS bool
	NginxForceWhy    string
	RealIPInNginx    bool
	RealIPSpoofable  bool
	RealIPSpoofWhy   string
	Sites            []originSiteAudit
}

func (o *originServerAudit) siteForHost(host string) *originSiteAudit {
	for i := range o.Sites {
		if o.Sites[i].matchesHost(host) {
			return &o.Sites[i]
		}
	}
	return nil
}

type cloudFirewallTarget struct {
	Provider      string // "tencent" or "aliyun"
	InstanceID    string
	InstanceName  string
	Region        string
	ServerID      int64
	Loaded        bool
	LoadErr       error
	TencentSource *tencent.Server
	AliyunSource  *aliyun.Server
	TencentRules  []tencent.FirewallRule
	AliyunRules   []aliyun.FirewallRule
}

type protectedEndpoint struct {
	Provider     string // "cloudflare" or "edgeone"
	Zone         string
	Host         string
	OriginAddr   string
	OriginIP     string
	RequiredPort []int
	SSLMode      string
}

var (
	nginxReturnHTTPSRe  = regexp.MustCompile(`(?i)\breturn\s+30[1278]\s+https://`)
	nginxRewriteHTTPSRe = regexp.MustCompile(`(?i)\brewrite\s+\S+\s+https://[^\s;]+(?:\s+(?:permanent|redirect))?\s*;`)
	nginxFwdProtoGuard  = regexp.MustCompile(`(?i)\$http_x_forwarded_proto|\$http_cf_visitor`)
	nginxRealIPFromRe   = regexp.MustCompile(`(?i)\bset_real_ip_from\s+([^;\s]+)\s*;`)
	nginxRealIPHdrRe    = regexp.MustCompile(`(?i)\breal_ip_header\s+([^;\s]+)\s*;`)
)

func stripNginxComments(conf string) []string {
	var lines []string
	for _, raw := range strings.Split(strings.ReplaceAll(conf, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if idx := strings.Index(line, " #"); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
		}
		lines = append(lines, line)
	}
	return lines
}

// nginxForcesHTTPS detects unconditional or $scheme/$server_port HTTP->HTTPS
// redirects that loop infinitely when Cloudflare connects over HTTP (flexible).
// Redirects guarded by $http_x_forwarded_proto / $http_cf_visitor are safe.
func nginxForcesHTTPS(conf string) (bool, string) {
	lines := stripNginxComments(conf)
	recentSafeGuard := 0
	for _, line := range lines {
		if nginxFwdProtoGuard.MatchString(line) {
			recentSafeGuard = 4
			continue
		}
		if recentSafeGuard > 0 {
			recentSafeGuard--
			if strings.Contains(line, "}") {
				recentSafeGuard = 0
			}
			continue
		}
		if nginxReturnHTTPSRe.MatchString(line) || nginxRewriteHTTPSRe.MatchString(line) {
			return true, line
		}
	}
	return false, ""
}

// nginxRealIPInspect checks Nginx config text for set_real_ip_from and flags
// 0.0.0.0/0 or ::/0 trust-all ranges as spoofable.
func nginxRealIPInspect(conf string) (configured, spoofable bool, evidence string) {
	var hdr string
	var wideSource string
	for _, line := range stripNginxComments(conf) {
		if m := nginxRealIPHdrRe.FindStringSubmatch(line); m != nil {
			hdr = m[1]
		}
		for _, m := range nginxRealIPFromRe.FindAllStringSubmatch(line, -1) {
			configured = true
			src := strings.TrimSpace(m[1])
			if src == "0.0.0.0/0" || src == "::/0" || src == "0.0.0.0/0," {
				spoofable = true
				wideSource = src
			}
		}
	}
	if spoofable {
		if hdr != "" {
			evidence = fmt.Sprintf("set_real_ip_from %s; real_ip_header %s;", wideSource, hdr)
		} else {
			evidence = fmt.Sprintf("set_real_ip_from %s;", wideSource)
		}
	}
	return configured, spoofable, evidence
}

func auditPortCovers(spec string, port int) bool {
	spec = strings.TrimSpace(spec)
	if spec == "" || strings.EqualFold(spec, "ALL") || spec == "-1/-1" || spec == "1/65535" {
		return true
	}
	// Aliyun uses "80/80" or "8000/8100" slash ranges; normalize "/" to "-" for integer ranges.
	if aStr, bStr, ok := strings.Cut(spec, "/"); ok {
		a, err1 := strconv.Atoi(strings.TrimSpace(aStr))
		b, err2 := strconv.Atoi(strings.TrimSpace(bStr))
		if err1 == nil && err2 == nil {
			if a < 0 || b < 0 {
				return true
			}
			return port >= a && port <= b
		}
	}
	for _, part := range strings.Split(spec, ",") {
		lo, hi, isRange := strings.Cut(strings.TrimSpace(part), "-")
		a, err := strconv.Atoi(strings.TrimSpace(lo))
		if err != nil {
			continue
		}
		b := a
		if isRange {
			if v, err2 := strconv.Atoi(strings.TrimSpace(hi)); err2 == nil {
				b = v
			}
		}
		if port >= a && port <= b {
			return true
		}
	}
	return false
}

func (a *App) ensureFirewallLoaded(ctx context.Context, fw *cloudFirewallTarget) {
	if fw.Loaded {
		return
	}
	fw.Loaded = true
	fctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	switch fw.Provider {
	case "tencent":
		tc := a.tencentClient()
		if tc == nil || fw.TencentSource == nil {
			return
		}
		s := *fw.TencentSource
		if s.Kind == tencent.Lighthouse {
			fw.TencentRules, fw.LoadErr = tc.LighthouseFirewall(fctx, s.Region, s.ID)
		} else if len(s.Groups) > 0 {
			fw.TencentRules, fw.LoadErr = tc.SecurityGroupIngress(fctx, s.Region, s.Groups[0])
		}
	case "aliyun":
		ac := a.aliyunClient()
		if ac == nil || fw.AliyunSource == nil {
			return
		}
		fw.AliyunRules, fw.LoadErr = ac.Firewall(fctx, *fw.AliyunSource)
	}
}

func checkCloudFirewallTCPPort(fw *cloudFirewallTarget, port int) (allowed bool, reason string) {
	if fw.LoadErr != nil {
		return true, "" // fail-open on read error so we never emit false-positive criticals
	}
	switch fw.Provider {
	case "tencent":
		if fw.TencentSource != nil && fw.TencentSource.Kind != tencent.Lighthouse && len(fw.TencentSource.Groups) == 0 {
			return true, ""
		}
		for _, r := range fw.TencentRules {
			proto := strings.ToUpper(strings.TrimSpace(r.Protocol))
			if proto != "" && proto != "ALL" && proto != "TCP" {
				continue
			}
			if !auditPortCovers(r.Port, port) {
				continue
			}
			src := r.Source()
			if strings.EqualFold(r.Action, "DROP") && (src == "" || src == "0.0.0.0/0" || src == "::/0") {
				return false, fmt.Sprintf("腾讯云防火墙/安全组规则显式拒绝 TCP %d（%s %s 来源 %s）", port, r.Protocol, orDash(r.Port), orDash(src))
			}
			if strings.EqualFold(r.Action, "ACCEPT") {
				return true, ""
			}
		}
		return false, fmt.Sprintf("腾讯云实例 %s（%s）防火墙/安全组未放行入站 TCP %d 端口", fw.InstanceID, fw.Region, port)

	case "aliyun":
		for _, r := range fw.AliyunRules {
			proto := strings.ToUpper(strings.TrimSpace(r.Protocol))
			if proto != "" && proto != "ALL" && proto != "TCP" && proto != "TCP+UDP" {
				continue
			}
			if !auditPortCovers(r.Port, port) {
				continue
			}
			if strings.EqualFold(r.Policy, "drop") && (r.Source == "" || r.Source == "0.0.0.0/0" || r.Source == "::/0") {
				return false, fmt.Sprintf("阿里云防火墙/安全组规则显式拒绝 TCP %d（端口 %s 来源 %s）", port, orDash(r.Port), orDash(r.Source))
			}
			if r.Policy == "" || strings.EqualFold(r.Policy, "accept") {
				return true, ""
			}
		}
		return false, fmt.Sprintf("阿里云实例 %s（%s）防火墙/安全组未放行入站 TCP %d 端口", fw.InstanceID, fw.Region, port)
	}
	return true, ""
}

func auditFilterMatches(domain, zone, filter string) bool {
	if filter == "" {
		return true
	}
	domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
	zone = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(zone)), ".")
	if domain == filter || strings.HasSuffix(domain, "."+filter) {
		return true
	}
	if zone != "" && domain == zone && strings.HasSuffix(filter, "."+zone) {
		return true
	}
	return false
}

func isNonHTTPSubdomain(sub string) bool {
	sub = strings.ToLower(strings.TrimSpace(sub))
	if idx := strings.IndexByte(sub, '.'); idx > 0 {
		sub = sub[:idx]
	}
	switch sub {
	case "mail", "smtp", "imap", "pop", "pop3", "mx", "ftp", "sftp", "ssh", "vpn", "wireguard":
		return true
	default:
		return false
	}
}

// AuditCrossCloud correlates Cloudflare, Tencent EdgeOne/DNSPod/Lighthouse/CVM,
// and Aliyun DNS/ECS/SWAS against 1Panel, Baota, and Linux origin servers to
// deterministically detect 7 high-impact cross-layer SSL, DNS, Real-IP, and
// firewall outages/vulnerabilities.
func (a *App) AuditCrossCloud(ctx context.Context, domainFilter string) (CrossCloudAuditReport, error) {
	filter := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domainFilter)), ".")
	cf := a.cloudflareClient()
	tc := a.tencentClient()
	ac := a.aliyunClient()

	rep := CrossCloudAuditReport{
		CheckedAt:    now(),
		DomainFilter: filter,
		Providers: map[string]bool{
			"cloudflare": cf != nil,
			"tencent":    tc != nil,
			"aliyun":     ac != nil,
		},
		Findings: []CrossCloudFinding{},
	}

	// 1. Gather Miao Panel servers + panel sites + Nginx profile signals.
	servers, _ := a.Store.ListServers()
	rep.ServersChecked = len(servers)
	originsByID := map[int64]*originServerAudit{}
	originByAddr := map[string]*originServerAudit{}

	for _, sv := range servers {
		oa := &originServerAudit{
			Server:      sv,
			RealIPSince: a.realIPSince(sv.ID),
		}
		if h := strings.ToLower(strings.TrimSpace(sv.Host)); h != "" {
			oa.Addrs = append(oa.Addrs, h)
			originByAddr[h] = oa
		}
		if raw, _, err := a.Store.GetProfile(sv.ID); err == nil && strings.TrimSpace(raw) != "" {
			p := profile.Parse(raw)
			webLines := strings.Join(p.Section("web"), "\n")
			oa.WebConfRaw = webLines
			oa.NginxForcesHTTPS, oa.NginxForceWhy = nginxForcesHTTPS(webLines)
			oa.RealIPInNginx, oa.RealIPSpoofable, oa.RealIPSpoofWhy = nginxRealIPInspect(webLines)
		}

		// Inspect 1Panel or Baota site details when configured.
		switch sv.Adapter {
		case "1panel":
			if ps, err := a.OnePanel(sv.ID); err == nil && ps.HasKey && ps.Port > 0 {
				sctx, cancel := context.WithTimeout(ctx, 15*time.Second)
				pErr := a.withPanel(sctx, sv.ID, func(_ store.Server, _ sshx.Conn, p *onepanel.Client) error {
					sites, err := p.SearchWebsites(sctx)
					if err != nil {
						return err
					}
					for _, summary := range sites {
						d, err := siteDetail(sctx, p, summary.ID)
						if err != nil {
							continue
						}
						sa := buildSiteAudit(d)
						oa.Sites = append(oa.Sites, sa)
						if cfg, spoof, why := nginxRealIPInspect(d.Conf); cfg {
							oa.RealIPInNginx = true
							if spoof {
								oa.RealIPSpoofable, oa.RealIPSpoofWhy = true, why
							}
						}
					}
					return nil
				})
				cancel()
				if pErr != nil {
					rep.Notes = append(rep.Notes, fmt.Sprintf("服务器 %s 1Panel 读取跳过：%v", sv.Name, pErr))
				}
			}
		case "bt":
			if bs, err := a.BT(sv.ID); err == nil && bs.HasKey && bs.Port > 0 {
				sctx, cancel := context.WithTimeout(ctx, 15*time.Second)
				bErr := a.withBT(sctx, sv.ID, func(_ store.Server, _ sshx.Conn, b *btpanel.Client) error {
					sites, err := b.Sites(sctx)
					if err != nil {
						return err
					}
					for _, summary := range sites {
						d, err := btSiteDetail(sctx, b, uint(summary.ID))
						if err != nil {
							continue
						}
						sa := buildSiteAudit(d)
						oa.Sites = append(oa.Sites, sa)
						if cfg, spoof, why := nginxRealIPInspect(d.Conf); cfg {
							oa.RealIPInNginx = true
							if spoof {
								oa.RealIPSpoofable, oa.RealIPSpoofWhy = true, why
							}
						}
					}
					return nil
				})
				cancel()
				if bErr != nil {
					rep.Notes = append(rep.Notes, fmt.Sprintf("服务器 %s 宝塔读取跳过：%v", sv.Name, bErr))
				}
			}
		}

		originsByID[sv.ID] = oa
	}

	// 2. Gather Tencent & Aliyun Cloud Instances (linking PublicIPs -> Server & Firewall).
	fwByIP := map[string]*cloudFirewallTarget{}
	if tc != nil {
		if list, err := a.TencentServers(ctx, false); err == nil {
			for i := range list.Servers {
				cs := list.Servers[i]
				srcCopy := cs.Server
				fw := &cloudFirewallTarget{
					Provider:      "tencent",
					InstanceID:    cs.ID,
					InstanceName:  cs.Name,
					Region:        cs.Region,
					ServerID:      cs.ServerID,
					TencentSource: &srcCopy,
				}
				for _, ip := range cs.PublicIPs {
					ipKey := strings.ToLower(strings.TrimSpace(ip))
					if ipKey == "" {
						continue
					}
					fwByIP[ipKey] = fw
					if cs.ServerID > 0 && originsByID[cs.ServerID] != nil && originByAddr[ipKey] == nil {
						originByAddr[ipKey] = originsByID[cs.ServerID]
					}
				}
				if cs.ServerID > 0 && originsByID[cs.ServerID] != nil {
					h := strings.ToLower(strings.TrimSpace(originsByID[cs.ServerID].Server.Host))
					if h != "" && fwByIP[h] == nil {
						fwByIP[h] = fw
					}
				}
			}
		} else {
			rep.Notes = append(rep.Notes, "腾讯云服务器列表读取跳过："+err.Error())
		}
	}
	if ac != nil {
		if list, err := a.AliyunServers(ctx, false); err == nil {
			for i := range list.Servers {
				as := list.Servers[i]
				srcCopy := as.Server
				fw := &cloudFirewallTarget{
					Provider:     "aliyun",
					InstanceID:   as.ID,
					InstanceName: as.Name,
					Region:       as.Region,
					ServerID:     as.ServerID,
					AliyunSource: &srcCopy,
				}
				for _, ip := range as.PublicIPs {
					ipKey := strings.ToLower(strings.TrimSpace(ip))
					if ipKey == "" {
						continue
					}
					if fwByIP[ipKey] == nil {
						fwByIP[ipKey] = fw
					}
					if as.ServerID > 0 && originsByID[as.ServerID] != nil && originByAddr[ipKey] == nil {
						originByAddr[ipKey] = originsByID[as.ServerID]
					}
				}
				if as.ServerID > 0 && originsByID[as.ServerID] != nil {
					h := strings.ToLower(strings.TrimSpace(originsByID[as.ServerID].Server.Host))
					if h != "" && fwByIP[h] == nil {
						fwByIP[h] = fw
					}
				}
			}
		} else {
			rep.Notes = append(rep.Notes, "阿里云服务器列表读取跳过："+err.Error())
		}
	}

	resolveOrigin := func(addr, host string) *originServerAudit {
		key := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(addr)), ".")
		if oa := originByAddr[key]; oa != nil {
			return oa
		}
		// Fallback for servers reached via loopback/tunnel whose panel owns host.
		for _, sv := range servers {
			oa := originsByID[sv.ID]
			if oa != nil && oa.siteForHost(host) != nil {
				return oa
			}
		}
		return nil
	}

	addFinding := func(fd CrossCloudFinding) {
		if !auditFilterMatches(fd.Domain, fd.Zone, filter) {
			return
		}
		if fd.Evidence == nil {
			fd.Evidence = map[string]any{}
		}
		rep.Findings = append(rep.Findings, fd)
	}

	// Track protected origin IPs -> list of proxied domains protecting them (for DNS_ORIGIN_IP_LEAK),
	// and protected endpoints (for REALIP_MISSING_OR_SPOOFABLE & ORIGIN_PORT_BLOCKED_BY_CLOUD_FW).
	protectedIPHosts := map[string][]string{}
	protectedIPZones := map[string]map[string]bool{}
	var endpoints []protectedEndpoint

	recordProtectedIP := func(ipAddr, zoneName, host string) {
		parsed := net.ParseIP(strings.TrimSpace(ipAddr))
		if parsed == nil {
			return
		}
		canon := strings.ToLower(parsed.String())
		if !containsFold(protectedIPHosts[canon], host) {
			protectedIPHosts[canon] = append(protectedIPHosts[canon], host)
		}
		if protectedIPZones[canon] == nil {
			protectedIPZones[canon] = map[string]bool{}
		}
		protectedIPZones[canon][strings.ToLower(zoneName)] = true
	}

	type unproxiedRecord struct {
		Provider  string // cloudflare, dnspod, alidns
		Zone      string
		Subdomain string
		FQDN      string
		RecordID  string
		Type      string
		IP        string
	}
	var unproxied []unproxiedRecord

	// 3. Audit Cloudflare Zones (SSL modes, Redirect Loops, Fake HTTPS, 525/526 Strict Cert, DNS Records).
	if cf != nil {
		zones, err := cf.Zones(ctx)
		if err != nil {
			rep.Notes = append(rep.Notes, "Cloudflare 站点列表读取失败："+err.Error())
		}
		for _, z := range zones {
			zn := strings.ToLower(z.Name)
			if z.Paused || strings.EqualFold(z.Status, "moved") || strings.EqualFold(z.Status, "deactivated") {
				continue
			}
			if filter != "" && zn != filter && !strings.HasSuffix(filter, "."+zn) && !strings.HasSuffix(zn, "."+filter) {
				continue
			}
			rep.ZonesChecked++
			ssl, sslErr := cf.ZoneSSLSettings(ctx, z.ID)
			if sslErr != nil {
				rep.Notes = append(rep.Notes, fmt.Sprintf("Cloudflare 站点 %s SSL 设置读取失败：%v", z.Name, sslErr))
				continue
			}
			recs, recErr := cf.RecordsForZone(ctx, z.ID, z.Name)
			if recErr != nil {
				rep.Notes = append(rep.Notes, fmt.Sprintf("Cloudflare 站点 %s DNS 记录读取失败：%v", z.Name, recErr))
				continue
			}

			var proxiedRecs []cloudflare.DNSRecord
			for _, r := range recs {
				if r.Proxied {
					proxiedRecs = append(proxiedRecs, r)
					if r.Type == "A" || r.Type == "AAAA" {
						recordProtectedIP(r.Content, z.Name, r.Name)
					}
					var reqPorts []int
					switch ssl.SSL {
					case "flexible":
						reqPorts = []int{80}
					case "full", "strict":
						reqPorts = []int{443}
					}
					endpoints = append(endpoints, protectedEndpoint{
						Provider:     "cloudflare",
						Zone:         z.Name,
						Host:         strings.ToLower(r.Name),
						OriginAddr:   strings.TrimSpace(r.Content),
						OriginIP:     canonicalIP(r.Content),
						RequiredPort: reqPorts,
						SSLMode:      ssl.SSL,
					})
				} else if r.Type == "A" || r.Type == "AAAA" {
					if ip := canonicalIP(r.Content); ip != "" {
						unproxied = append(unproxied, unproxiedRecord{
							Provider:  "cloudflare",
							Zone:      z.Name,
							Subdomain: r.Subdomain,
							FQDN:      strings.ToLower(r.Name),
							RecordID:  r.ID,
							Type:      r.Type,
							IP:        ip,
						})
					}
				}
			}

			if len(proxiedRecs) == 0 {
				continue
			}

			switch ssl.SSL {
			case "off":
				mode := "full"
				allOriginValid := true
				checkedAnySite := false
				for _, r := range proxiedRecs {
					if oa := resolveOrigin(r.Content, r.Name); oa != nil {
						if sa := oa.siteForHost(r.Name); sa != nil {
							checkedAnySite = true
							if ok, _ := sa.validCertFor(r.Name); !ok {
								allOriginValid = false
							}
						}
					}
				}
				if checkedAnySite && allOriginValid {
					mode = "strict"
				}
				addFinding(CrossCloudFinding{
					Code:     AuditCFSSLOff,
					Severity: "crit",
					Domain:   z.Name,
					Zone:     z.Name,
					Provider: "cloudflare",
					Title:    fmt.Sprintf("Cloudflare 站点 %s 关闭了 SSL/TLS 加密（mode=off）", z.Name),
					Detail:   fmt.Sprintf("站点 %s 下有 %d 条已开启橙云代理的解析记录，但 SSL/TLS 模式为 off，所有 HTTPS 访问会被拒绝或降级为明文 HTTP。", z.Name, len(proxiedRecs)),
					Evidence: map[string]any{
						"zoneId":         z.ID,
						"sslMode":        ssl.SSL,
						"alwaysUseHttps": ssl.AlwaysUseHTTPS,
						"proxiedCount":   len(proxiedRecs),
					},
					Remediations: []AuditRemediation{
						{
							Capability: "cf.ssl.mode.set",
							Summary:    fmt.Sprintf("将 Cloudflare 站点 %s 的 SSL/TLS 模式设为 %s", z.Name, mode),
							Params:     map[string]any{"domain": z.Name, "mode": mode},
						},
						{
							Capability: "cf.https.always.set",
							Summary:    fmt.Sprintf("开启站点 %s 的「始终使用 HTTPS」", z.Name),
							Params:     map[string]any{"domain": z.Name, "enabled": "on"},
						},
					},
				})

			case "flexible":
				loopHosts := map[string]bool{}
				var firstOrigin *originServerAudit
				var firstSite *originSiteAudit
				for _, r := range proxiedRecs {
					host := strings.ToLower(r.Name)
					oa := resolveOrigin(r.Content, host)
					if oa == nil {
						continue
					}
					if firstOrigin == nil {
						firstOrigin = oa
					}
					sa := oa.siteForHost(host)
					if sa != nil && firstSite == nil {
						firstSite = sa
					}
					forces, why := false, ""
					if sa != nil && sa.ForcesHTTPS {
						forces, why = true, sa.ForceReason
					} else if oa.NginxForcesHTTPS {
						forces, why = true, oa.NginxForceWhy
					}
					if !forces {
						continue
					}
					if loopHosts[host] {
						continue
					}
					loopHosts[host] = true

					targetMode := "full"
					if sa != nil {
						if ok, _ := sa.validCertFor(host); ok {
							targetMode = "strict"
						}
					}
					rems := []AuditRemediation{{
						Capability: "cf.ssl.mode.set",
						Summary:    fmt.Sprintf("将 Cloudflare 站点 %s 的 SSL/TLS 模式从 flexible 改为 %s，立即解除无限重定向故障", z.Name, targetMode),
						Params:     map[string]any{"domain": z.Name, "mode": targetMode},
					}}
					if sa != nil && !sa.HTTPSEnabled && (oa.Server.Adapter == "1panel" || oa.Server.Adapter == "bt") {
						rems = []AuditRemediation{
							{
								Capability: "cert.issue",
								ServerID:   oa.Server.ID,
								Summary:    fmt.Sprintf("在源站服务器 %s 为 %s 申请有效证书并开启 HTTPS", oa.Server.Name, host),
								Params:     map[string]any{"domain": host, "website": sa.Primary, "http_mode": "HTTPAlso"},
							},
							{
								Capability: "cf.ssl.mode.set",
								Summary:    fmt.Sprintf("将 Cloudflare 站点 %s 的 SSL/TLS 模式改为 strict", z.Name),
								Params:     map[string]any{"domain": z.Name, "mode": "strict"},
							},
						}
					}
					addFinding(CrossCloudFinding{
						Code:       AuditCFFlexibleRedirectLoop,
						Severity:   "crit",
						Domain:     host,
						Zone:       z.Name,
						Provider:   "cloudflare",
						ServerID:   oa.Server.ID,
						ServerName: oa.Server.Name,
						Title:      fmt.Sprintf("%s 触发无限重定向循环（ERR_TOO_MANY_REDIRECTS）", host),
						Detail:     fmt.Sprintf("Cloudflare 站点 %s 的 SSL 模式为 flexible（固定通过明文 HTTP:80 回源），而源站服务器 %s 强制把 HTTP 301/302 跳转到 HTTPS（%s），导致浏览器陷入无限重定向死循环无法打开网站。", z.Name, oa.Server.Name, why),
						Evidence: map[string]any{
							"zone":           z.Name,
							"cloudflareSsl":  "flexible",
							"record":         host,
							"origin":         r.Content,
							"originRedirect": why,
						},
						Remediations: rems,
					})
				}

				// Emit CF_FLEXIBLE_FAKE_HTTPS whenever any proxied record in the flexible zone is not already reported as a redirect loop.
				if len(loopHosts) < len(proxiedRecs) {
					var affected []string
					for _, r := range proxiedRecs {
						h := strings.ToLower(r.Name)
						if !loopHosts[h] && !containsFold(affected, h) {
							affected = append(affected, h)
						}
					}
					rems := []AuditRemediation{}
					var srvID int64
					var srvName string
					if firstOrigin != nil {
						srvID, srvName = firstOrigin.Server.ID, firstOrigin.Server.Name
					}
					if firstSite != nil {
						if ok, _ := firstSite.validCertFor(affected[0]); ok {
							rems = append(rems, AuditRemediation{
								Capability: "cf.ssl.mode.set",
								Summary:    fmt.Sprintf("源站已有有效证书，将站点 %s 的 SSL 模式升级为 strict（全程加密校验）", z.Name),
								Params:     map[string]any{"domain": z.Name, "mode": "strict"},
							})
						} else if firstOrigin != nil && (firstOrigin.Server.Adapter == "1panel" || firstOrigin.Server.Adapter == "bt") {
							rems = append(rems,
								AuditRemediation{
									Capability: "cert.issue",
									ServerID:   firstOrigin.Server.ID,
									Summary:    fmt.Sprintf("先在服务器 %s 为 %s 申请自动续签证书（http_mode=HTTPAlso）", firstOrigin.Server.Name, firstSite.Primary),
									Params:     map[string]any{"domain": firstSite.Primary, "website": firstSite.Primary, "http_mode": "HTTPAlso"},
								},
								AuditRemediation{
									Capability: "cf.ssl.mode.set",
									Summary:    fmt.Sprintf("再将 Cloudflare 站点 %s 的 SSL 模式升级为 strict", z.Name),
									Params:     map[string]any{"domain": z.Name, "mode": "strict"},
								},
							)
						}
					}
					if len(rems) == 0 {
						rems = append(rems, AuditRemediation{
							Capability: "cf.ssl.mode.set",
							Summary:    fmt.Sprintf("源站配好证书后，将 Cloudflare 站点 %s 的 SSL 模式升级为 strict", z.Name),
							Params:     map[string]any{"domain": z.Name, "mode": "strict"},
						})
					}
					addFinding(CrossCloudFinding{
						Code:         AuditCFFlexibleFakeHTTPS,
						Severity:     "warn",
						Domain:       affected[0],
						Zone:         z.Name,
						Provider:     "cloudflare",
						ServerID:     srvID,
						ServerName:   srvName,
						Title:        fmt.Sprintf("站点 %s 使用 Cloudflare Flexible「伪 HTTPS」（回源链路明文裸奔）", z.Name),
						Detail:       fmt.Sprintf("访客浏览器虽显示 HTTPS 锁标志，但 Cloudflare 到源站的公网回源链路（%s）使用明文 HTTP，登录密码、Cookie 与接口数据可被中间网络窃听；一旦源站误开强制 HTTPS 还会立刻导致全站重定向死循环。", strings.Join(affected, "、")),
						Evidence:     map[string]any{"zone": z.Name, "cloudflareSsl": "flexible", "unencryptedOriginHosts": affected},
						Remediations: rems,
					})
				}

			case "strict":
				seenHost := map[string]bool{}
				for _, r := range proxiedRecs {
					host := strings.ToLower(r.Name)
					if seenHost[host] {
						continue
					}
					oa := resolveOrigin(r.Content, host)
					if oa == nil {
						continue
					}
					sa := oa.siteForHost(host)
					if sa == nil {
						continue
					}
					ok, why := sa.validCertFor(host)
					if ok {
						continue
					}
					seenHost[host] = true
					errCode := "526 Invalid SSL Certificate"
					if !sa.HTTPSEnabled {
						errCode = "525 SSL Handshake Failed"
					}
					var rems []AuditRemediation
					switch {
					case sa.HTTPSEnabled && sa.CertDays != nil && *sa.CertDays < 0 && sa.CertDomain != "" && oa.Server.Adapter == "1panel":
						rems = append(rems, AuditRemediation{
							Capability: "cert.renew",
							ServerID:   oa.Server.ID,
							Summary:    fmt.Sprintf("立即在服务器 %s 续签 %s 的过期证书", oa.Server.Name, sa.CertDomain),
							Params:     map[string]any{"domain": sa.CertDomain},
						})
					case oa.Server.Adapter == "1panel" || oa.Server.Adapter == "bt":
						rems = append(rems, AuditRemediation{
							Capability: "cert.issue",
							ServerID:   oa.Server.ID,
							Summary:    fmt.Sprintf("在服务器 %s 为 %s 签发覆盖该域名的有效证书并开启 HTTPS", oa.Server.Name, host),
							Params:     map[string]any{"domain": host, "website": sa.Primary, "http_mode": "HTTPAlso"},
						})
					}
					if sa.HTTPSEnabled {
						rems = append(rems, AuditRemediation{
							Capability: "cf.ssl.mode.set",
							Summary:    fmt.Sprintf("紧急恢复可选：临时将站点 %s 降级为 full（不校验源站证书签发机构与有效期），修好源站证书后再改回 strict", z.Name),
							Params:     map[string]any{"domain": z.Name, "mode": "full"},
						})
					}
					addFinding(CrossCloudFinding{
						Code:         AuditCFStrictOriginCertBad,
						Severity:     "crit",
						Domain:       host,
						Zone:         z.Name,
						Provider:     "cloudflare",
						ServerID:     oa.Server.ID,
						ServerName:   oa.Server.Name,
						Title:        fmt.Sprintf("%s 在 Cloudflare Strict 模式下源站证书无效（触发 Error %s）", host, errCode[:3]),
						Detail:       fmt.Sprintf("Cloudflare 站点 %s 开启了 Full (Strict) 严格证书校验，但源站服务器 %s 上的网站 %s %s，会导致边缘回源握手失败并返回 Cloudflare Error %s。", z.Name, oa.Server.Name, sa.Primary, why, errCode),
						Evidence:     map[string]any{"zone": z.Name, "cloudflareSsl": "strict", "host": host, "originProblem": why, "cloudflareError": errCode},
						Remediations: rems,
					})
				}
			}
		}
	}

	// 4. Correlate Tencent EdgeOne (Origin HTTPS cert validity, protected origin IPs, required ports) + DNSPod sibling records.
	eoZonesByServer := map[int64][]string{}
	if tc != nil {
		if eoZones, err := tc.Zones(ctx); err == nil {
			for _, z := range eoZones {
				zn := strings.ToLower(z.ZoneName)
				if z.Paused || z.Status == "initializing" {
					continue
				}
				if filter != "" && zn != filter && !strings.HasSuffix(filter, "."+zn) && !strings.HasSuffix(zn, "."+filter) {
					continue
				}
				rep.ZonesChecked++
				ads, err := tc.AccelerationDomains(ctx, z.ZoneID, "")
				if err != nil {
					continue
				}
				for _, ad := range ads {
					if ad.DomainStatus == "offline" {
						continue
					}
					host := strings.ToLower(ad.DomainName)
					orig := strings.TrimSpace(ad.OriginDetail.Origin)
					recordProtectedIP(orig, z.ZoneName, host)
					httpPort := int(ad.HTTPOriginPort)
					if httpPort <= 0 {
						httpPort = 80
					}
					httpsPort := int(ad.HTTPSOriginPort)
					if httpsPort <= 0 {
						httpsPort = 443
					}
					var reqPorts []int
					switch strings.ToUpper(ad.OriginProtocol) {
					case "HTTPS":
						reqPorts = []int{httpsPort}
					case "FOLLOW":
						reqPorts = []int{httpPort, httpsPort}
					default:
						reqPorts = []int{httpPort}
					}
					endpoints = append(endpoints, protectedEndpoint{
						Provider:     "edgeone",
						Zone:         z.ZoneName,
						Host:         host,
						OriginAddr:   orig,
						OriginIP:     canonicalIP(orig),
						RequiredPort: reqPorts,
						SSLMode:      strings.ToUpper(ad.OriginProtocol),
					})

					oa := resolveOrigin(orig, host)
					if oa != nil {
						if !containsFold(eoZonesByServer[oa.Server.ID], z.ZoneName) {
							eoZonesByServer[oa.Server.ID] = append(eoZonesByServer[oa.Server.ID], z.ZoneName)
						}
						if strings.EqualFold(ad.OriginProtocol, "HTTPS") {
							if sa := oa.siteForHost(host); sa != nil {
								if ok, why := sa.validCertFor(host); !ok {
									var rems []AuditRemediation
									if oa.Server.Adapter == "1panel" || oa.Server.Adapter == "bt" {
										rems = append(rems, AuditRemediation{
											Capability: "cert.issue",
											ServerID:   oa.Server.ID,
											Summary:    fmt.Sprintf("在服务器 %s 为 %s 签发有效证书并开启 HTTPS", oa.Server.Name, host),
											Params:     map[string]any{"domain": host, "website": sa.Primary, "http_mode": "HTTPAlso"},
										})
									}
									rems = append(rems, AuditRemediation{
										Capability: "eo.origin.set",
										Summary:    fmt.Sprintf("或临时把 EdgeOne 域名 %s 改为 HTTP 回源以恢复访问", host),
										Params:     map[string]any{"domain": host, "origin": orig, "origin_protocol": "HTTP"},
									})
									addFinding(CrossCloudFinding{
										Code:         AuditCFStrictOriginCertBad,
										Severity:     "crit",
										Domain:       host,
										Zone:         z.ZoneName,
										Provider:     "edgeone",
										ServerID:     oa.Server.ID,
										ServerName:   oa.Server.Name,
										Title:        fmt.Sprintf("EdgeOne 域名 %s 使用 HTTPS 回源，但源站证书无效", host),
										Detail:       fmt.Sprintf("EdgeOne 加速域名 %s 配置为 HTTPS 回源到服务器 %s，但源站网站 %s %s，会导致边缘回源 TLS 握手失败（502/525/526）。", host, oa.Server.Name, sa.Primary, why),
										Evidence:     map[string]any{"zone": z.ZoneName, "originProtocol": ad.OriginProtocol, "host": host, "originProblem": why},
										Remediations: rems,
									})
								}
							}
						}
					}
				}
			}
		}
		if dpDomains, err := tc.Domains(ctx); err == nil {
			for _, d := range dpDomains {
				dn := strings.ToLower(d.Name)
				if d.Status == "PAUSE" || (filter != "" && dn != filter && !strings.HasSuffix(filter, "."+dn) && !strings.HasSuffix(dn, "."+filter)) {
					continue
				}
				recs, err := tc.Records(ctx, d.Name, "")
				if err != nil {
					continue
				}
				for _, r := range recs {
					if r.Status == "DISABLE" || (r.Type != "A" && r.Type != "AAAA") {
						continue
					}
					if ip := canonicalIP(r.Value); ip != "" {
						unproxied = append(unproxied, unproxiedRecord{
							Provider:  "dnspod",
							Zone:      d.Name,
							Subdomain: r.Name,
							FQDN:      fullName(r.Name, d.Name),
							RecordID:  strconv.FormatUint(r.RecordID, 10),
							Type:      r.Type,
							IP:        ip,
						})
					}
				}
			}
		}
	}

	// 5. Gather sibling Alidns A/AAAA records for cross-DNS origin IP leak correlation.
	if ac != nil {
		if aliDomains, err := ac.Domains(ctx); err == nil {
			for _, d := range aliDomains {
				dn := strings.ToLower(d.Name)
				if filter != "" && dn != filter && !strings.HasSuffix(filter, "."+dn) && !strings.HasSuffix(dn, "."+filter) {
					continue
				}
				recs, err := ac.Records(ctx, d.Name)
				if err != nil {
					continue
				}
				for _, r := range recs {
					if r.Status == "disabled" || (r.Type != "A" && r.Type != "AAAA") {
						continue
					}
					if ip := canonicalIP(r.Value); ip != "" {
						unproxied = append(unproxied, unproxiedRecord{
							Provider:  "alidns",
							Zone:      d.Name,
							Subdomain: r.Name,
							FQDN:      fullName(r.Name, d.Name),
							RecordID:  r.ID,
							Type:      r.Type,
							IP:        ip,
						})
					}
				}
			}
		}
	}

	// 6. Rule 5: DNS_ORIGIN_IP_LEAK — unproxied grey-cloud or sibling DNS records exposing a protected origin IP.
	seenLeak := map[string]bool{}
	for _, rec := range unproxied {
		protectedHosts := protectedIPHosts[rec.IP]
		if len(protectedHosts) == 0 {
			continue
		}
		// Only correlate within the same zone/root domain or when targeting a managed Miao Panel server IP.
		oa := originByAddr[rec.IP]
		sameZone := protectedIPZones[rec.IP][strings.ToLower(rec.Zone)]
		if !sameZone && oa == nil {
			continue
		}
		// If the exact same FQDN already points via EdgeOne CNAME on default line, skip self-noise if it is the only host (not possible since rec is A/AAAA).
		leakKey := rec.Provider + "|" + rec.FQDN + "|" + rec.IP
		if seenLeak[leakKey] {
			continue
		}
		seenLeak[leakKey] = true

		var srvID int64
		var srvName string
		if oa != nil {
			srvID, srvName = oa.Server.ID, oa.Server.Name
		}
		var rems []AuditRemediation
		noteExtra := ""
		if rec.Provider == "cloudflare" && !isNonHTTPSubdomain(rec.Subdomain) {
			rems = append(rems, AuditRemediation{
				Capability: "cf.dns.proxy.set",
				Summary:    fmt.Sprintf("为 Cloudflare 记录 %s 开启橙云代理，隐藏真实源站 IP", rec.FQDN),
				Params: map[string]any{
					"domain":    rec.Zone,
					"record_id": rec.RecordID,
					"subdomain": rec.Subdomain,
					"proxied":   "on",
				},
			})
		} else {
			noteExtra = "该记录为非 HTTP 业务记录或位于旁路 DNS 服务商，建议在源站云防火墙将 80/443 入站来源收敛至 CDN 节点网段，或将邮件/SSH 解析迁离 Web 源站 IP。"
		}
		addFinding(CrossCloudFinding{
			Code:       AuditDNSOriginIPLeak,
			Severity:   "warn",
			Domain:     rec.FQDN,
			Zone:       rec.Zone,
			Provider:   rec.Provider,
			ServerID:   srvID,
			ServerName: srvName,
			Title:      fmt.Sprintf("直连解析记录 %s（%s）暴露了受 CDN/WAF 保护的源站真实 IP", rec.FQDN, rec.Provider),
			Detail:     fmt.Sprintf("源站 IP %s 正在由 %s 通过边缘代理保护，但记录 %s（%s %s）处于灰云/直连状态，攻击者可通过子域名扫描定位真实源站 IP 并绕过 WAF/DDoS 防护直接攻击源站。%s", rec.IP, strings.Join(protectedHosts, "、"), rec.FQDN, rec.Type, rec.IP, noteExtra),
			Evidence: map[string]any{
				"leakingRecord":  rec.FQDN,
				"leakingType":    rec.Type,
				"dnsProvider":    rec.Provider,
				"originIp":       rec.IP,
				"protectedHosts": protectedHosts,
			},
			Remediations: rems,
		})
	}

	// 7. Rule 6: REALIP_MISSING_OR_SPOOFABLE & Rule 7: ORIGIN_PORT_BLOCKED_BY_CLOUD_FW.
	type serverEdgeGroup struct {
		oa        *originServerAudit
		providers map[string]bool
		hosts     []string
		zones     []string
	}
	byServer := map[int64]*serverEdgeGroup{}

	type fwPortNeed struct {
		fw        *cloudFirewallTarget
		oa        *originServerAudit
		ports     map[int]bool
		hosts     []string
		providers map[string]bool
		zones     []string
	}
	byFW := map[string]*fwPortNeed{}

	for _, ep := range endpoints {
		oa := resolveOrigin(ep.OriginAddr, ep.Host)
		if oa != nil {
			g := byServer[oa.Server.ID]
			if g == nil {
				g = &serverEdgeGroup{oa: oa, providers: map[string]bool{}}
				byServer[oa.Server.ID] = g
			}
			g.providers[ep.Provider] = true
			if !containsFold(g.hosts, ep.Host) {
				g.hosts = append(g.hosts, ep.Host)
			}
			if !containsFold(g.zones, ep.Zone) {
				g.zones = append(g.zones, ep.Zone)
			}
		}

		var fw *cloudFirewallTarget
		if ep.OriginIP != "" {
			fw = fwByIP[ep.OriginIP]
		}
		if fw == nil && oa != nil {
			fw = fwByIP[strings.ToLower(strings.TrimSpace(oa.Server.Host))]
		}
		if fw != nil && len(ep.RequiredPort) > 0 {
			key := fw.Provider + "|" + fw.Region + "|" + fw.InstanceID
			need := byFW[key]
			if need == nil {
				need = &fwPortNeed{fw: fw, oa: oa, ports: map[int]bool{}, providers: map[string]bool{}}
				byFW[key] = need
			}
			need.providers[ep.Provider] = true
			for _, p := range ep.RequiredPort {
				need.ports[p] = true
			}
			if !containsFold(need.hosts, ep.Host) {
				need.hosts = append(need.hosts, ep.Host)
			}
			if !containsFold(need.zones, ep.Zone) {
				need.zones = append(need.zones, ep.Zone)
			}
		}
	}

	// Evaluate Rule 6 per proxied origin server.
	for _, g := range byServer {
		oa := g.oa
		sort.Strings(g.hosts)
		sort.Strings(g.zones)
		prov := singleOrMulti(g.providers)

		if oa.RealIPSpoofable {
			rems := buildRealIPRemediations(oa.Server.ID, eoZonesByServer[oa.Server.ID], g.providers["edgeone"])
			addFinding(CrossCloudFinding{
				Code:       AuditRealIPMissingOrSpoof,
				Severity:   "warn",
				Domain:     g.hosts[0],
				Zone:       g.zones[0],
				Provider:   prov,
				ServerID:   oa.Server.ID,
				ServerName: oa.Server.Name,
				Title:      fmt.Sprintf("服务器 %s 的 Nginx 真实 IP 配置信任全网（0.0.0.0/0），访客 IP 可被任意伪造", oa.Server.Name),
				Detail:     fmt.Sprintf("服务器 %s 承载着 %s 等边缘代理域名，但其 Nginx 配置包含 %q，信任来自任何地址的请求头。攻击者只要直连源站即可伪造任意 X-Forwarded-For / CF-Connecting-IP 绕过限流、登录审计与自动封禁。", oa.Server.Name, strings.Join(g.hosts, "、"), oa.RealIPSpoofWhy),
				Evidence: map[string]any{
					"mode":           "spoofable",
					"nginxDirective": oa.RealIPSpoofWhy,
					"proxiedDomains": g.hosts,
					"serverId":       oa.Server.ID,
				},
				Remediations: rems,
			})
			continue
		}

		if oa.RealIPSince == "" && !oa.RealIPInNginx {
			rems := buildRealIPRemediations(oa.Server.ID, eoZonesByServer[oa.Server.ID], g.providers["edgeone"])
			addFinding(CrossCloudFinding{
				Code:       AuditRealIPMissingOrSpoof,
				Severity:   "warn",
				Domain:     g.hosts[0],
				Zone:       g.zones[0],
				Provider:   prov,
				ServerID:   oa.Server.ID,
				ServerName: oa.Server.Name,
				Title:      fmt.Sprintf("服务器 %s 未配置真实访客 IP 还原，访问日志只会记录 CDN 边缘节点 IP", oa.Server.Name),
				Detail:     fmt.Sprintf("域名 %s 经过 %s 代理回源到服务器 %s，但该服务器尚未配置 Nginx Real-IP 还原，导致访问统计（UV/地区）、高风险 IP 识别与自动封禁看到的全部是 CDN 节点地址。", strings.Join(g.hosts, "、"), prov, oa.Server.Name),
				Evidence: map[string]any{
					"mode":           "missing",
					"proxiedDomains": g.hosts,
					"serverId":       oa.Server.ID,
				},
				Remediations: rems,
			})
		}
	}

	// Evaluate Rule 7 per targeted cloud instance firewall.
	for _, need := range byFW {
		a.ensureFirewallLoaded(ctx, need.fw)
		var ports []int
		for p := range need.ports {
			ports = append(ports, p)
		}
		sort.Ints(ports)

		var blockedPorts []int
		var reasons []string
		for _, p := range ports {
			if ok, why := checkCloudFirewallTCPPort(need.fw, p); !ok {
				blockedPorts = append(blockedPorts, p)
				reasons = append(reasons, why)
			}
		}
		if len(blockedPorts) == 0 {
			continue
		}
		sort.Strings(need.hosts)
		sort.Strings(need.zones)
		prov := singleOrMulti(need.providers)
		var srvID int64
		var srvName string
		if need.oa != nil {
			srvID, srvName = need.oa.Server.ID, need.oa.Server.Name
		} else if need.fw.ServerID > 0 && originsByID[need.fw.ServerID] != nil {
			srvID, srvName = need.fw.ServerID, originsByID[need.fw.ServerID].Server.Name
		}

		var portStrs []string
		for _, p := range blockedPorts {
			portStrs = append(portStrs, strconv.Itoa(p))
		}
		var rems []AuditRemediation
		if need.fw.Provider == "tencent" {
			portSpec := strings.Join(portStrs, ",")
			rems = append(rems, AuditRemediation{
				Capability: "cloud.firewall.open",
				ServerID:   srvID,
				Summary:    fmt.Sprintf("在腾讯云实例 %s 防火墙/安全组放行 TCP %s 回源端口", need.fw.InstanceID, portSpec),
				Params: map[string]any{
					"instance":    need.fw.InstanceID,
					"region":      need.fw.Region,
					"port":        portSpec,
					"protocol":    "TCP",
					"description": "CDN/WAF 回源端口",
				},
			})
		} else if need.fw.Provider == "aliyun" {
			for _, ps := range portStrs {
				rems = append(rems, AuditRemediation{
					Capability: "aliyun.firewall.open",
					ServerID:   srvID,
					Summary:    fmt.Sprintf("在阿里云实例 %s 防火墙/安全组放行 TCP %s 回源端口", need.fw.InstanceID, ps),
					Params: map[string]any{
						"instance":    need.fw.InstanceID,
						"region":      need.fw.Region,
						"port":        ps,
						"protocol":    "TCP",
						"description": "CDN/WAF 回源端口",
					},
				})
			}
		}

		addFinding(CrossCloudFinding{
			Code:       AuditOriginPortBlockedByFW,
			Severity:   "crit",
			Domain:     need.hosts[0],
			Zone:       need.zones[0],
			Provider:   prov,
			ServerID:   srvID,
			ServerName: srvName,
			Title:      fmt.Sprintf("源站云防火墙拦截了回源 TCP %s 端口（将导致 Cloudflare Error 522 / 回源超时）", strings.Join(portStrs, ",")),
			Detail:     fmt.Sprintf("边缘代理域名 %s 需要连接源站实例 %s（%s %s）的 TCP %s 端口回源，但云端入站防火墙/安全组未放行（%s），外部边缘节点回源将连接超时并返回 Error 522。", strings.Join(need.hosts, "、"), need.fw.InstanceID, need.fw.Provider, need.fw.Region, strings.Join(portStrs, ","), strings.Join(reasons, "；")),
			Evidence: map[string]any{
				"cloudProvider": need.fw.Provider,
				"instanceId":    need.fw.InstanceID,
				"region":        need.fw.Region,
				"blockedPorts":  blockedPorts,
				"affectedHosts": need.hosts,
				"reasons":       reasons,
			},
			Remediations: rems,
		})
	}

	// Sort deterministically: crit -> warn -> info, then Domain, then Code.
	sevRank := map[string]int{"crit": 0, "warn": 1, "info": 2}
	sort.SliceStable(rep.Findings, func(i, j int) bool {
		a, b := rep.Findings[i], rep.Findings[j]
		if sevRank[a.Severity] != sevRank[b.Severity] {
			return sevRank[a.Severity] < sevRank[b.Severity]
		}
		if a.Domain != b.Domain {
			return a.Domain < b.Domain
		}
		return a.Code < b.Code
	})

	rep.Summary.Total = len(rep.Findings)
	for _, fd := range rep.Findings {
		switch fd.Severity {
		case "crit":
			rep.Summary.Crit++
		case "warn":
			rep.Summary.Warn++
		default:
			rep.Summary.Info++
		}
	}
	return rep, nil
}

func buildSiteAudit(d SiteDetailView) originSiteAudit {
	sa := originSiteAudit{
		Panel:        d.Panel,
		Primary:      strings.ToLower(d.Site.Domain),
		HTTPSEnabled: d.HTTPS.Enable,
		HTTPMode:     d.HTTPS.Mode,
		CertDomain:   d.HTTPS.Cert,
		CertNames:    d.HTTPS.CertNames,
		CertDays:     d.HTTPS.Days,
		Uncovered:    d.HTTPS.Uncovered,
		Conf:         d.Conf,
	}
	for _, dm := range d.Domains {
		if !containsFold(sa.Domains, dm.Domain) {
			sa.Domains = append(sa.Domains, strings.ToLower(dm.Domain))
		}
	}
	switch {
	case d.HTTPS.Enable && (d.HTTPS.Mode == "HTTPToHTTPS" || d.HTTPS.Mode == "HTTPSOnly"):
		sa.ForcesHTTPS = true
		sa.ForceReason = fmt.Sprintf("%s 站点开启了强制 HTTPS（%s）", d.Panel, d.HTTPS.Mode)
	default:
		if ok, line := nginxForcesHTTPS(d.Conf + "\n" + d.Rewrite); ok {
			sa.ForcesHTTPS = true
			sa.ForceReason = "Nginx 配置包含跳转指令：" + line
		}
	}
	return sa
}

func canonicalIP(raw string) string {
	ip := net.ParseIP(strings.TrimSpace(raw))
	if ip == nil {
		return ""
	}
	return strings.ToLower(ip.String())
}

func singleOrMulti(m map[string]bool) string {
	if len(m) == 1 {
		for k := range m {
			return k
		}
	}
	return "multi"
}

func buildRealIPRemediations(serverID int64, eoZones []string, hasEO bool) []AuditRemediation {
	rems := []AuditRemediation{{
		Capability: "nginx.realip",
		ServerID:   serverID,
		Summary:    "在服务器 Nginx 配置防伪造的真实访客 IP 还原",
	}}
	if hasEO {
		for _, zn := range eoZones {
			rems = append(rems, AuditRemediation{
				Capability: "eo.clientip.header",
				Summary:    fmt.Sprintf("在 EdgeOne 站点 %s 配置携带共享密钥访客 IP 请求头", zn),
				Params:     map[string]any{"domain": zn},
			})
		}
	}
	return rems
}

// AuditPlanRequest asks Miao Panel to turn a Cross-Cloud Audit finding's
// remediations into a human-reviewed, reversible Checklist Plan.
type AuditPlanRequest struct {
	Code         string             `json:"code"`
	Domain       string             `json:"domain"`
	Title        string             `json:"title"`
	Detail       string             `json:"detail"`
	ServerID     int64              `json:"serverId,omitempty"`
	Remediations []AuditRemediation `json:"remediations"`
}

// ProposeCrossCloudAudit validates each remediation step against the registered
// capability policy and stores a Checklist Plan ready for confirmation.
func (a *App) ProposeCrossCloudAudit(ctx context.Context, req AuditPlanRequest) (PlanView, error) {
	if len(req.Remediations) == 0 {
		return PlanView{}, userErr("这项诊断没有可自动执行的修复步骤")
	}
	if len(req.Remediations) > 10 {
		return PlanView{}, userErr("单次修复清单最多包含 10 个步骤")
	}

	var serverID int64
	steps := make([]core.Step, 0, len(req.Remediations))
	for _, rem := range req.Remediations {
		capName := strings.TrimSpace(rem.Capability)
		if capName == "" {
			return PlanView{}, userErr("修复步骤缺少操作类型")
		}
		if capName == freeCapability {
			return PlanView{}, userErr("跨云体检一键修复不允许直接提交自由命令")
		}
		if rem.ServerID > 0 {
			if serverID != 0 && serverID != rem.ServerID {
				return PlanView{}, userErr("修复步骤跨越了多台不同的源站服务器，请按服务器分开执行")
			}
			serverID = rem.ServerID
		}
		params := map[string]any{}
		for k, v := range rem.Params {
			params[k] = v
		}
		summary := strings.TrimSpace(rem.Summary)
		if summary == "" {
			summary = capName
		}
		steps = append(steps, core.Step{
			Capability: capName,
			Summary:    summary,
			Params:     params,
		})
	}
	if serverID == 0 && req.ServerID > 0 {
		serverID = req.ServerID
	}

	adapter := noServer
	if serverID > 0 {
		sv, err := a.Store.GetServer(serverID)
		if err != nil {
			return PlanView{}, userErr("找不到源站服务器（编号 %d）", serverID)
		}
		adapter = sv.Adapter
	}

	a.fillRealIP(steps)
	for _, st := range steps {
		r, err := actions.Resolve(st.Capability, st.Params, adapter)
		if err != nil {
			return PlanView{}, userErr("步骤 %s 无法在当前环境执行：%v", st.Capability, err)
		}
		if adapter == noServer && r.Impl.NeedsServer() {
			return PlanView{}, userErr("步骤 %s 需要关联源站服务器后才能生成清单", st.Capability)
		}
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		if d := strings.TrimSpace(req.Domain); d != "" {
			title = "跨云体检修复：" + d
		} else {
			title = "跨云安全隐患修复"
		}
	} else if !strings.HasPrefix(title, "修复") && !strings.HasPrefix(title, "跨云") {
		title = "修复：" + title
	}
	reason := strings.TrimSpace(req.Detail)
	if reason == "" {
		reason = "由跨云与源站联合体检生成。请逐项核对后勾选执行，执行后支持一键撤销。"
	} else {
		reason += "\n确认勾选后才会执行；可回滚步骤支持一键撤销。"
	}

	p, _, err := a.proposePlan(ctx, "user", serverID, title, reason, steps)
	if err != nil {
		return PlanView{}, err
	}
	return a.Plan(p.ID)
}
