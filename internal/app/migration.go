package app

import (
	"context"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/btpanel"
	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
	"github.com/bocmiao/CloudConsoleWithAI/internal/onepanel"
	"github.com/bocmiao/CloudConsoleWithAI/internal/profile"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

// SiteMigrationRequest describes a cross-panel / cross-server site migration
// preflight and traffic-switch planning request (e.g. Baota -> 1Panel or 1Panel -> 1Panel).
type SiteMigrationRequest struct {
	SourceServerID int64  `json:"sourceServerId"`
	TargetServerID int64  `json:"targetServerId"`
	Domain         string `json:"domain"`
	TargetType     string `json:"targetType,omitempty"`     // "", "auto", "proxy", "static"
	TargetProxy    string `json:"targetProxy,omitempty"`    // optional backend URL override for proxy sites
	IssueCert      *bool  `json:"issueCert,omitempty"`      // nil = smart default
	IncludeCutover *bool  `json:"includeCutover,omitempty"` // nil = true when DNS/CDN provider is detected
	DryRun         bool   `json:"dryRun,omitempty"`         // true = read-only preflight only, do not store a Plan
}

// MigrationSourceInfo summarizes the inspected source server and website posture.
type MigrationSourceInfo struct {
	ServerID     int64    `json:"serverId"`
	ServerName   string   `json:"serverName"`
	Host         string   `json:"host"`
	Adapter      string   `json:"adapter"` // bt, 1panel, linux
	PanelReady   bool     `json:"panelReady"`
	SiteFound    bool     `json:"siteFound"`
	Primary      string   `json:"primary"`
	Domains      []string `json:"domains"`
	SiteType     string   `json:"siteType"` // php, proxy, static, runtime, deployment, unknown
	Runtime      string   `json:"runtime,omitempty"`
	SiteDir      string   `json:"siteDir,omitempty"`
	ProxyTarget  string   `json:"proxyTarget,omitempty"`
	ExtraProxies int      `json:"extraProxies"`
	HasRewrite   bool     `json:"hasRewrite"`
	HTTPSEnabled bool     `json:"httpsEnabled"`
	HTTPMode     string   `json:"httpMode,omitempty"`
	CertNames    []string `json:"certNames,omitempty"`
	CertDays     *int     `json:"certDays,omitempty"`
	HasDatabase  bool     `json:"hasDatabase"`
	Databases    []string `json:"databases,omitempty"`
}

// MigrationTargetInfo summarizes the target 1Panel server's readiness.
type MigrationTargetInfo struct {
	ServerID         int64    `json:"serverId"`
	ServerName       string   `json:"serverName"`
	Host             string   `json:"host"`
	Adapter          string   `json:"adapter"`
	PanelReady       bool     `json:"panelReady"`
	OpenRestyReady   bool     `json:"openRestyReady"`
	OpenRestyVersion string   `json:"openRestyVersion,omitempty"`
	SiteExists       bool     `json:"siteExists"`
	ExistingDomains  []string `json:"existingDomains,omitempty"`
	MatchingCert     string   `json:"matchingCert,omitempty"`
	MatchingCertDays *int     `json:"matchingCertDays,omitempty"`
	RootDiskUsePct   *int     `json:"rootDiskUsePct,omitempty"`
	PlannedType      string   `json:"plannedType"` // proxy or static
	PlannedProxy     string   `json:"plannedProxy,omitempty"`
	PlannedHTTPMode  string   `json:"plannedHttpMode"`
}

// MigrationCutoverInfo summarizes how DNS / CDN traffic will switch to the target server.
type MigrationCutoverInfo struct {
	Detected       bool   `json:"detected"`
	Provider       string `json:"provider,omitempty"` // edgeone, cloudflare, dnspod, alidns
	ProviderLabel  string `json:"providerLabel,omitempty"`
	ZoneName       string `json:"zoneName,omitempty"`
	Subdomain      string `json:"subdomain,omitempty"`
	CurrentOrigin  string `json:"currentOrigin,omitempty"`
	TargetOrigin   string `json:"targetOrigin,omitempty"`
	Proxied        bool   `json:"proxied,omitempty"`
	SSLMode        string `json:"sslMode,omitempty"` // Cloudflare SSL mode or EdgeOne origin protocol
	Capability     string `json:"capability,omitempty"`
	RollbackMethod string `json:"rollbackMethod,omitempty"`
}

// MigrationCheck is one deterministic preflight check result.
type MigrationCheck struct {
	Code   string `json:"code"`
	Level  string `json:"level"` // ok, warn, crit
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

// MigrationStepPreview previews one staged capability step before creating a Plan.
type MigrationStepPreview struct {
	Stage      string         `json:"stage"`      // target_prepare, target_https, traffic_cutover
	StageLabel string         `json:"stageLabel"` // 阶段名称
	Capability string         `json:"capability"`
	Title      string         `json:"title"`
	Summary    string         `json:"summary"`
	Via        string         `json:"via,omitempty"`
	Risk       core.Risk      `json:"risk"`
	Downtime   string         `json:"downtime,omitempty"`
	Reversible bool           `json:"reversible"`
	Executable bool           `json:"executable"`
	Blocked    string         `json:"blocked,omitempty"`
	Params     map[string]any `json:"params,omitempty"`
}

// MigrationPreflight holds the full read-only cross-panel migration assessment.
type MigrationPreflight struct {
	CheckedAt     string                 `json:"checkedAt"`
	Ready         bool                   `json:"ready"` // true when no crit checks block plan creation
	Domain        string                 `json:"domain"`
	Source        MigrationSourceInfo    `json:"source"`
	Target        MigrationTargetInfo    `json:"target"`
	Cutover       MigrationCutoverInfo   `json:"cutover"`
	Checks        []MigrationCheck       `json:"checks"`
	ManualSteps   []string               `json:"manualSteps"`
	SmokeCommands []string               `json:"smokeCommands"`
	ProposedSteps []MigrationStepPreview `json:"proposedSteps"`
}

// MigrationPlanResponse is returned by POST /api/sites/migrate-plan.
type MigrationPlanResponse struct {
	Preflight MigrationPreflight `json:"preflight"`
	Plan      *PlanView          `json:"plan,omitempty"`
}

type stagedMigrationStep struct {
	stage      string
	stageLabel string
	step       core.Step
}

// PreviewSiteMigration performs a strictly read-only cross-panel migration preflight
// (used by both the WebUI wizard preview and the read-only MCP tool).
func (a *App) PreviewSiteMigration(ctx context.Context, req SiteMigrationRequest) (MigrationPreflight, error) {
	req.DryRun = true
	res, err := a.buildSiteMigration(ctx, req)
	return res.Preflight, err
}

// ProposeSiteMigration runs the migration preflight and, unless req.DryRun is true,
// saves the staged Checklist Plan on TargetServerID so the user can execute and undo it.
func (a *App) ProposeSiteMigration(ctx context.Context, req SiteMigrationRequest) (MigrationPlanResponse, error) {
	return a.buildSiteMigration(ctx, req)
}

func (a *App) buildSiteMigration(ctx context.Context, req SiteMigrationRequest) (MigrationPlanResponse, error) {
	domain := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(req.Domain)), ".")
	if domain == "" || !strings.Contains(domain, ".") {
		return MigrationPlanResponse{}, userErr("请填写要迁移的站点域名，例如 blog.example.com")
	}
	if req.SourceServerID <= 0 || req.TargetServerID <= 0 {
		return MigrationPlanResponse{}, userErr("请选择源服务器和目标 1Panel 服务器")
	}
	if req.SourceServerID == req.TargetServerID {
		return MigrationPlanResponse{}, userErr("源服务器和目标服务器不能是同一台机器")
	}

	srcSv, err := a.Store.GetServer(req.SourceServerID)
	if err != nil {
		return MigrationPlanResponse{}, userErr("找不到源服务器（编号 %d）", req.SourceServerID)
	}
	dstSv, err := a.Store.GetServer(req.TargetServerID)
	if err != nil {
		return MigrationPlanResponse{}, userErr("找不到目标服务器（编号 %d）", req.TargetServerID)
	}

	pf := MigrationPreflight{
		CheckedAt:     now(),
		Ready:         true,
		Domain:        domain,
		Checks:        []MigrationCheck{},
		ManualSteps:   []string{},
		SmokeCommands: []string{},
		ProposedSteps: []MigrationStepPreview{},
		Source: MigrationSourceInfo{
			ServerID:   srcSv.ID,
			ServerName: srcSv.Name,
			Host:       srcSv.Host,
			Adapter:    srcSv.Adapter,
			Primary:    domain,
			Domains:    []string{domain},
			SiteType:   "unknown",
		},
		Target: MigrationTargetInfo{
			ServerID:        dstSv.ID,
			ServerName:      dstSv.Name,
			Host:            dstSv.Host,
			Adapter:         dstSv.Adapter,
			PlannedHTTPMode: "HTTPAlso",
		},
		Cutover: MigrationCutoverInfo{
			TargetOrigin: strings.TrimSpace(dstSv.Host),
		},
	}

	addCheck := func(code, level, title, detail string) {
		if level == "crit" {
			pf.Ready = false
		}
		pf.Checks = append(pf.Checks, MigrationCheck{Code: code, Level: level, Title: title, Detail: detail})
	}

	// 1. Inspect source server profile & panel site details.
	if raw, _, pErr := a.Store.GetProfile(srcSv.ID); pErr == nil && strings.TrimSpace(raw) != "" {
		parsed := profile.Parse(raw)
		if len(parsed.Databases) > 0 {
			pf.Source.HasDatabase = true
			pf.Source.Databases = append([]string(nil), parsed.Databases...)
		}
		for _, w := range append(append([]string(nil), parsed.Websites...), parsed.Panel.Websites...) {
			if strings.EqualFold(strings.TrimSpace(w), domain) {
				pf.Source.SiteFound = true
			}
		}
	}

	var srcDetail *SiteDetailView
	switch srcSv.Adapter {
	case "bt":
		if bs, bErr := a.BT(srcSv.ID); bErr == nil && bs.HasKey && bs.Port > 0 {
			pf.Source.PanelReady = true
			sctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := a.withBT(sctx, srcSv.ID, func(_ store.Server, _ sshx.Conn, b *btpanel.Client) error {
				sites, err := b.Sites(sctx)
				if err != nil {
					return err
				}
				for _, s := range sites {
					d, dErr := btSiteDetail(sctx, b, uint(s.ID))
					if dErr != nil {
						continue
					}
					if siteMatchesDomain(d, domain) {
						srcDetail = &d
						return nil
					}
				}
				return nil
			})
			cancel()
			if err != nil {
				addCheck("SOURCE_PANEL_READ", "warn", "读取源站宝塔面板失败，按基础域名模式规划", err.Error())
			}
		} else {
			addCheck("SOURCE_BT_UNCONFIGURED", "warn", "源服务器尚未配置宝塔 API 接口", "建议先在源服务器「连接设置 → 宝塔接口」配置密钥，以便自动提取绑定域名、反向代理、伪静态与 SSL 状态。")
		}

	case "1panel":
		if ps, pErr := a.OnePanel(srcSv.ID); pErr == nil && ps.HasKey && ps.Port > 0 {
			pf.Source.PanelReady = true
			sctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := a.withPanel(sctx, srcSv.ID, func(_ store.Server, _ sshx.Conn, p *onepanel.Client) error {
				sites, err := p.SearchWebsites(sctx)
				if err != nil {
					return err
				}
				for _, s := range sites {
					d, dErr := siteDetail(sctx, p, s.ID)
					if dErr != nil {
						continue
					}
					if siteMatchesDomain(d, domain) {
						srcDetail = &d
						return nil
					}
				}
				return nil
			})
			cancel()
			if err != nil {
				addCheck("SOURCE_PANEL_READ", "warn", "读取源站 1Panel 面板失败，按基础域名模式规划", err.Error())
			}
		} else {
			addCheck("SOURCE_1PANEL_UNCONFIGURED", "warn", "源服务器尚未配置 1Panel API 接口", "建议先在源服务器「连接设置 → 1Panel 接口」配置密钥，以便自动提取完整站点配置。")
		}
	}

	var extraSubProxies []ProxyView
	var srcRewrite, srcRewriteTpl string
	if srcDetail != nil {
		pf.Source.SiteFound = true
		pf.Source.Primary = strings.ToLower(strings.TrimSpace(srcDetail.Site.Domain))
		pf.Source.SiteType = srcDetail.Site.Type
		pf.Source.Runtime = srcDetail.Site.Runtime
		pf.Source.SiteDir = srcDetail.SiteDir
		if pf.Source.SiteDir == "" {
			pf.Source.SiteDir = srcDetail.Site.SitePath
		}
		pf.Source.ProxyTarget = strings.TrimSpace(srcDetail.Proxy)
		var dms []string
		if pf.Source.Primary != "" {
			dms = append(dms, pf.Source.Primary)
		}
		for _, dm := range srcDetail.Domains {
			h := strings.ToLower(strings.TrimSpace(dm.Domain))
			if h != "" && !containsFold(dms, h) {
				dms = append(dms, h)
			}
		}
		if !containsFold(dms, domain) {
			dms = append([]string{domain}, dms...)
		}
		pf.Source.Domains = dms
		for _, pr := range srcDetail.Proxies {
			if !pr.Enabled {
				continue
			}
			if pf.Source.ProxyTarget == "" && (pr.Path == "/" || pr.Name == "root") {
				pf.Source.ProxyTarget = strings.TrimSpace(pr.Target)
				continue
			}
			extraSubProxies = append(extraSubProxies, pr)
		}
		pf.Source.ExtraProxies = len(extraSubProxies)
		srcRewrite = strings.TrimSpace(srcDetail.Rewrite)
		srcRewriteTpl = strings.TrimSpace(srcDetail.RewriteName)
		pf.Source.HasRewrite = srcRewrite != ""
		pf.Source.HTTPSEnabled = srcDetail.HTTPS.Enable
		pf.Source.HTTPMode = srcDetail.HTTPS.Mode
		pf.Source.CertNames = srcDetail.HTTPS.CertNames
		pf.Source.CertDays = srcDetail.HTTPS.Days

		panelLabel := map[string]string{"bt": "宝塔", "1panel": "1Panel"}[srcDetail.Panel]
		if panelLabel == "" {
			panelLabel = srcSv.Adapter
		}
		addCheck("SOURCE_SITE_INSPECTED", "ok",
			fmt.Sprintf("已读取源站（%s · %s）站点配置", srcSv.Name, panelLabel),
			fmt.Sprintf("主域名 %s（共 %d 个域名），类型 %s，HTTPS %s。",
				pf.Source.Primary, len(pf.Source.Domains), pf.Source.SiteType, yesNoText(pf.Source.HTTPSEnabled)))
	} else if pf.Source.SiteFound {
		addCheck("SOURCE_SITE_DISCOVERED", "ok",
			fmt.Sprintf("在源服务器 %s 画像中发现站点 %s", srcSv.Name, domain),
			"未读取到面板详细配置，将按你指定的目标建站模式生成标准迁移清单。")
	} else {
		addCheck("SOURCE_SITE_NOT_FOUND", "warn",
			fmt.Sprintf("在源服务器 %s 未读取到 %s 的面板记录", srcSv.Name, domain),
			"仍可在目标 1Panel 服务器预先建站并准备切流清单，请确认域名拼写无误。")
	}

	// 2. Inspect target 1Panel server readiness.
	if dstSv.Adapter != "1panel" {
		addCheck("TARGET_NOT_1PANEL", "crit",
			fmt.Sprintf("目标服务器 %s 不是 1Panel 环境（当前：%s）", dstSv.Name, orDash(dstSv.Adapter)),
			"自动建站与证书编排目前支持迁移到 1Panel 目标服务器。请先在目标服务器安装 1Panel 并完成「识别环境」。")
	} else {
		if raw, _, pErr := a.Store.GetProfile(dstSv.ID); pErr == nil && strings.TrimSpace(raw) != "" {
			parsed := profile.Parse(raw)
			for _, d := range parsed.Disks {
				if d.Mount == "/" {
					pct := d.UsePct
					pf.Target.RootDiskUsePct = &pct
					if pct >= 90 {
						addCheck("TARGET_DISK_HIGH", "warn",
							fmt.Sprintf("目标服务器 %s 根分区已用 %d%%", dstSv.Name, pct),
							"迁移网站目录或数据库前建议先确认目标机剩余磁盘空间充足。")
					}
				}
			}
		}
		ps, pErr := a.OnePanel(dstSv.ID)
		if pErr != nil || !ps.HasKey || ps.Port <= 0 {
			addCheck("TARGET_1PANEL_NO_API", "crit",
				fmt.Sprintf("目标服务器 %s 尚未配置 1Panel API 接口", dstSv.Name),
				"请在目标服务器「连接设置 → 1Panel 接口」填写端口与 API 密钥后再生成迁移清单。")
		} else {
			pf.Target.PanelReady = true
			tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			tErr := a.withPanel(tctx, dstSv.ID, func(_ store.Server, _ sshx.Conn, p *onepanel.Client) error {
				apps, aErr := p.InstalledApps(tctx)
				if aErr == nil {
					for _, ap := range apps {
						if ap.AppKey == "openresty" {
							pf.Target.OpenRestyReady = strings.EqualFold(ap.Status, "running")
							pf.Target.OpenRestyVersion = ap.Version
						}
					}
				}
				sites, sErr := p.SearchWebsites(tctx)
				if sErr != nil {
					return sErr
				}
				primaryWant := pf.Source.Primary
				for _, s := range sites {
					if strings.EqualFold(s.PrimaryDomain, primaryWant) || strings.EqualFold(s.PrimaryDomain, domain) {
						pf.Target.SiteExists = true
						pf.Target.PrimaryDomainInit(s.PrimaryDomain)
						if d, dErr := siteDetail(tctx, p, s.ID); dErr == nil {
							for _, dm := range d.Domains {
								pf.Target.ExistingDomains = append(pf.Target.ExistingDomains, strings.ToLower(dm.Domain))
							}
						}
					}
				}
				if certs, cErr := p.SSLs(tctx); cErr == nil {
					var bestDays int = -99999
					for _, cert := range certs {
						names := sslNames(cert)
						if certCovers(names, domain) {
							_, dLeft := certDays(cert.ExpireDate)
							if dLeft != nil && *dLeft > 0 && *dLeft > bestDays {
								bestDays = *dLeft
								pf.Target.MatchingCert = cert.PrimaryDomain
								pf.Target.MatchingCertDays = dLeft
							}
						}
					}
				}
				return nil
			})
			cancel()
			if tErr != nil {
				addCheck("TARGET_1PANEL_CONNECT_FAIL", "crit",
					fmt.Sprintf("连接目标服务器 %s 的 1Panel 接口失败", dstSv.Name),
					tErr.Error())
			} else {
				if pf.Target.OpenRestyReady {
					addCheck("TARGET_OPENRESTY_OK", "ok",
						fmt.Sprintf("目标服务器 %s OpenResty %s 运行正常", dstSv.Name, pf.Target.OpenRestyVersion),
						"可直接在 1Panel 创建站点、加载伪静态与反向代理并平滑热重载。")
				} else {
					addCheck("TARGET_OPENRESTY_WARN", "warn",
						fmt.Sprintf("目标服务器 %s 未检测到运行中的 OpenResty", dstSv.Name),
						"1Panel 建站依赖 OpenResty，执行建站步骤前请确认已在目标 1Panel 应用商店启动 OpenResty。")
				}
				if pf.Target.SiteExists {
					addCheck("TARGET_SITE_EXISTS", "info",
						fmt.Sprintf("目标服务器 %s 已存在站点 %s", dstSv.Name, pf.Source.Primary),
						"将自动跳过重复新建站点步骤，仅补齐缺失的绑定域名、证书与流量切换步骤。")
				}
			}
		}
	}

	// 3. Determine planned target site type & backend.
	wantType := strings.ToLower(strings.TrimSpace(req.TargetType))
	wantProxy := strings.TrimSpace(req.TargetProxy)
	switch wantType {
	case "proxy":
		pf.Target.PlannedType = "proxy"
		if wantProxy == "" {
			wantProxy = pf.Source.ProxyTarget
		}
		if wantProxy == "" {
			wantProxy = "http://127.0.0.1:8080"
		}
		pf.Target.PlannedProxy = wantProxy
	case "static":
		pf.Target.PlannedType = "static"
	default: // "auto" or ""
		if wantProxy != "" || pf.Source.SiteType == "proxy" || pf.Source.ProxyTarget != "" {
			pf.Target.PlannedType = "proxy"
			if wantProxy != "" {
				pf.Target.PlannedProxy = wantProxy
			} else {
				pf.Target.PlannedProxy = pf.Source.ProxyTarget
			}
		} else {
			pf.Target.PlannedType = "static"
		}
	}

	if pf.Source.SiteType == "php" || strings.HasPrefix(strings.ToUpper(pf.Source.Runtime), "PHP") {
		addCheck("SOURCE_PHP_RUNTIME", "warn",
			fmt.Sprintf("源站为 PHP 动态站点（%s）", orDash(pf.Source.Runtime)),
			"宝塔传统本机 PHP 迁往 1Panel 时，若使用静态目录（static）仅能托管纯静态文件；WordPress/Typecho 等 PHP 程序建议在目标 1Panel 启动 PHP 运行环境或容器后，选择「反向代理」指向容器端口，并在切流前同步网站目录与数据库。")
		pf.ManualSteps = append(pf.ManualSteps,
			fmt.Sprintf("同步网站文件：将源站 %s 打包传至目标服务器 %s 对应站点目录（切流前保持源站正常运行）。", orDash(pf.Source.SiteDir), dstSv.Name))
	} else if pf.Source.SiteType == "static" && pf.Source.SiteDir != "" {
		pf.ManualSteps = append(pf.ManualSteps,
			fmt.Sprintf("同步静态文件：在执行最后一步切流前，将源站目录 %s 下的网页与资源文件同步至目标 1Panel 网站的 index 目录。", pf.Source.SiteDir))
	} else if pf.Target.PlannedType == "proxy" {
		pf.ManualSteps = append(pf.ManualSteps,
			fmt.Sprintf("确认目标后端服务：切流前请确认目标服务器 %s 上的后端应用已在 %s 正常监听响应。", dstSv.Name, pf.Target.PlannedProxy))
	}

	if pf.Source.HasDatabase {
		addCheck("SOURCE_DB_DETECTED", "warn",
			fmt.Sprintf("源服务器存在数据库服务（%s）", strings.Join(pf.Source.Databases, "、")),
			"跨机迁移不会自动覆盖目标数据库。若该站点依赖 MySQL/Redis，请在低峰期导出源库并导入目标 1Panel 数据库后再执行 DNS/CDN 切流步骤。")
		pf.ManualSteps = append(pf.ManualSteps,
			fmt.Sprintf("同步数据库：如该站点连接了 %s，请先在源站备份并导入目标 1Panel 数据库，核对连接配置。", strings.Join(pf.Source.Databases, "/")))
	}

	// 4. Inspect DNS / EdgeOne / Cloudflare / Alidns cutover path.
	a.inspectMigrationCutover(ctx, domain, dstSv, &pf, addCheck)

	// Decide safe HTTPMode on target 1Panel so we NEVER introduce a Cloudflare Flexible / EdgeOne HTTP redirect loop!
	safeHTTPMode := "HTTPToHTTPS"
	if (pf.Cutover.Provider == "cloudflare" && pf.Cutover.SSLMode == "flexible") ||
		(pf.Cutover.Provider == "edgeone" && strings.EqualFold(pf.Cutover.SSLMode, "HTTP")) ||
		(pf.Source.HTTPMode == "HTTPAlso") {
		safeHTTPMode = "HTTPAlso"
	}
	pf.Target.PlannedHTTPMode = safeHTTPMode

	// 5. Build staged executable steps on target 1Panel server (+ cloud cutover).
	primary := pf.Source.Primary
	if primary == "" {
		primary = domain
	}
	var staged []stagedMigrationStep

	// Stage 1: Target 1Panel site creation & domain/proxy/rewrite alignment.
	if !pf.Target.SiteExists {
		createParams := map[string]any{
			"domain": primary,
			"type":   pf.Target.PlannedType,
		}
		createSummary := fmt.Sprintf("在目标服务器 %s（1Panel）新建静态网站 %s", dstSv.Name, primary)
		if pf.Target.PlannedType == "proxy" {
			createParams["proxy"] = pf.Target.PlannedProxy
			createSummary = fmt.Sprintf("在目标服务器 %s（1Panel）新建反向代理网站 %s → %s", dstSv.Name, primary, pf.Target.PlannedProxy)
		}
		staged = append(staged, stagedMigrationStep{
			stage:      "target_prepare",
			stageLabel: "1. 目标机建站与环境对齐",
			step: core.Step{
				Capability: "site.create",
				Summary:    createSummary,
				Params:     createParams,
			},
		})
	}

	for _, dm := range pf.Source.Domains {
		if strings.EqualFold(dm, primary) || containsFold(pf.Target.ExistingDomains, dm) {
			continue
		}
		staged = append(staged, stagedMigrationStep{
			stage:      "target_prepare",
			stageLabel: "1. 目标机建站与环境对齐",
			step: core.Step{
				Capability: "site.domain.add",
				Summary:    fmt.Sprintf("为目标站点 %s 绑定附加域名 %s", primary, dm),
				Params:     map[string]any{"website": primary, "domain": dm, "port": 80},
			},
		})
	}

	for _, pr := range extraSubProxies {
		pParams := map[string]any{
			"website": primary,
			"name":    pr.Name,
			"path":    pr.Path,
			"target":  pr.Target,
		}
		if pr.Host != "" {
			pParams["host"] = pr.Host
		}
		staged = append(staged, stagedMigrationStep{
			stage:      "target_prepare",
			stageLabel: "1. 目标机建站与环境对齐",
			step: core.Step{
				Capability: "site.proxy.set",
				Summary:    fmt.Sprintf("同步子路径反向代理规则 %s（%s → %s）", pr.Name, pr.Path, pr.Target),
				Params:     pParams,
			},
		})
	}

	if pf.Source.HasRewrite && srcRewrite != "" {
		rwParams := map[string]any{
			"website": primary,
			"content": srcRewrite,
		}
		if srcRewriteTpl != "" && srcRewriteTpl != "default" && srcRewriteTpl != "current" && rewriteNameRe.MatchString(srcRewriteTpl) {
			rwParams["template"] = srcRewriteTpl
		}
		staged = append(staged, stagedMigrationStep{
			stage:      "target_prepare",
			stageLabel: "1. 目标机建站与环境对齐",
			step: core.Step{
				Capability: "site.rewrite.set",
				Summary:    fmt.Sprintf("同步源站 %s 的 Nginx 伪静态规则到目标站点", primary),
				Params:     rwParams,
			},
		})
	}

	// Stage 2: Target HTTPS certificate setup.
	wantCert := pf.Source.HTTPSEnabled || (pf.Cutover.Provider == "cloudflare" && (pf.Cutover.SSLMode == "strict" || pf.Cutover.SSLMode == "full")) ||
		(pf.Cutover.Provider == "edgeone" && strings.EqualFold(pf.Cutover.SSLMode, "HTTPS"))
	if req.IssueCert != nil {
		wantCert = *req.IssueCert
	}
	if pf.Target.MatchingCert != "" {
		staged = append(staged, stagedMigrationStep{
			stage:      "target_https",
			stageLabel: "2. 目标机证书与 HTTPS 防环保护",
			step: core.Step{
				Capability: "site.https.set",
				Summary:    fmt.Sprintf("使用目标 1Panel 已有证书 %s 开启 HTTPS（模式 %s，避免回源重定向死循环）", pf.Target.MatchingCert, safeHTTPMode),
				Params: map[string]any{
					"website":   primary,
					"enabled":   "on",
					"cert":      pf.Target.MatchingCert,
					"http_mode": safeHTTPMode,
				},
			},
		})
	} else if wantCert {
		// Note: Let's Encrypt HTTP-01 requires traffic already reaching target (or DNS validation);
		// placing cert.issue after cutover when DNS/CDN currently points elsewhere ensures HTTP-01 succeeds!
		certAfterCutover := pf.Cutover.Detected && pf.Cutover.CurrentOrigin != "" && !strings.EqualFold(pf.Cutover.CurrentOrigin, dstSv.Host)
		if certAfterCutover && pf.Cutover.Provider == "cloudflare" && pf.Cutover.SSLMode == "strict" {
			addCheck("CF_STRICT_CERT_ORDER", "warn",
				"Cloudflare 处于 Strict 严格证书校验模式，目标机尚无该域名证书",
				"建议先在目标 1Panel 上传已有源站证书或配置 DNS 验证证书后再切流；若使用 HTTP 验证申请新证书，切流瞬间在证书签发完成前可能短暂出现 525/526。")
		}
		certStep := stagedMigrationStep{
			stage:      "target_https",
			stageLabel: "2. 目标机证书与 HTTPS 防环保护",
			step:       buildMigrationCertStep(primary, pf.Source.Domains, safeHTTPMode, dstSv.Name),
		}
		if !certAfterCutover {
			staged = append(staged, certStep)
		} else {
			// Append cutover first, then immediate automatic Let's Encrypt issuance on target!
			if step, ok := buildCutoverStep(pf.Cutover, req.IncludeCutover); ok {
				staged = append(staged, step)
			}
			certStep.stageLabel = "3. 切流后自动签发目标机证书"
			staged = append(staged, certStep)
			goto stepsBuilt
		}
	}

	// Stage 3: DNS / CDN Traffic Cutover with instant Undo snapshot.
	if step, ok := buildCutoverStep(pf.Cutover, req.IncludeCutover); ok {
		staged = append(staged, step)
	}

stepsBuilt:
	// Smoke verification commands the operator can run locally before checking cutover.
	targetIP := strings.TrimSpace(dstSv.Host)
	if targetIP != "" {
		pf.SmokeCommands = append(pf.SmokeCommands,
			fmt.Sprintf("curl -sSIL --resolve %s:80:%s http://%s/ | head -n 15", domain, targetIP, domain))
		if pf.Target.MatchingCert != "" || pf.Source.HTTPSEnabled {
			pf.SmokeCommands = append(pf.SmokeCommands,
				fmt.Sprintf("curl -ksSIL --resolve %s:443:%s https://%s/ | head -n 15", domain, targetIP, domain))
		}
	}

	rawSteps := make([]core.Step, len(staged))
	for i := range staged {
		rawSteps[i] = staged[i].step
	}
	evalAdapter := dstSv.Adapter
	if evalAdapter == "" {
		evalAdapter = "1panel"
	}
	prepared := prepareSteps(append([]core.Step(nil), rawSteps...), evalAdapter)
	for i, st := range prepared {
		pf.ProposedSteps = append(pf.ProposedSteps, MigrationStepPreview{
			Stage:      staged[i].stage,
			StageLabel: staged[i].stageLabel,
			Capability: st.Capability,
			Title:      st.Title,
			Summary:    st.Summary,
			Via:        st.Via,
			Risk:       st.Risk,
			Downtime:   st.Downtime,
			Reversible: st.Reversible,
			Executable: st.Executable,
			Blocked:    st.Blocked,
			Params:     st.Params,
		})
	}

	if req.DryRun {
		return MigrationPlanResponse{Preflight: pf}, nil
	}
	if !pf.Ready {
		return MigrationPlanResponse{Preflight: pf}, userErr("迁移预检发现未满足的必要条件，请先按预检提示处理后再生成执行清单")
	}
	if len(rawSteps) == 0 {
		return MigrationPlanResponse{Preflight: pf}, userErr("目标服务器已存在该站点且未选择需要执行的切流或证书步骤")
	}
	for _, st := range pf.ProposedSteps {
		if !st.Executable {
			return MigrationPlanResponse{Preflight: pf}, userErr("步骤 %s 无法执行：%s", st.Capability, st.Blocked)
		}
	}

	title := fmt.Sprintf("跨机站点迁移：%s（%s → %s）", domain, srcSv.Name, dstSv.Name)
	reason := fmt.Sprintf("将站点 %s 从 %s（%s）平滑迁移到 %s（1Panel）：建议先勾选建站步骤并同步文件/数据库、完成本地冒烟验证后，再勾选执行最后一步流量切换。切流步骤自动记录旧源站地址，出现异常可一键秒级回滚。",
		domain, srcSv.Name, orDash(srcSv.Adapter), dstSv.Name)

	saved, _, err := a.proposePlan(ctx, "user", dstSv.ID, title, reason, rawSteps)
	if err != nil {
		return MigrationPlanResponse{Preflight: pf}, err
	}
	pv, err := a.Plan(saved.ID)
	if err != nil {
		return MigrationPlanResponse{Preflight: pf}, err
	}
	return MigrationPlanResponse{Preflight: pf, Plan: &pv}, nil
}

func (t *MigrationTargetInfo) PrimaryDomainInit(d string) {
	d = strings.ToLower(strings.TrimSpace(d))
	if d != "" && !containsFold(t.ExistingDomains, d) {
		t.ExistingDomains = append(t.ExistingDomains, d)
	}
}

func siteMatchesDomain(d SiteDetailView, want string) bool {
	if strings.EqualFold(strings.TrimSpace(d.Site.Domain), want) {
		return true
	}
	for _, dm := range d.Domains {
		if strings.EqualFold(strings.TrimSpace(dm.Domain), want) {
			return true
		}
	}
	return false
}

func sslNames(c onepanel.SSL) []string {
	out := []string{}
	if c.PrimaryDomain != "" {
		out = append(out, strings.ToLower(strings.TrimSpace(c.PrimaryDomain)))
	}
	for _, part := range strings.Split(c.Domains, ",") {
		p := strings.ToLower(strings.TrimSpace(part))
		if p != "" && !containsFold(out, p) {
			out = append(out, p)
		}
	}
	sort.Strings(out)
	return out
}

func buildMigrationCertStep(primary string, allDomains []string, httpMode, serverName string) core.Step {
	var others []string
	for _, d := range allDomains {
		if !strings.EqualFold(d, primary) && !strings.HasPrefix(d, "*.") {
			others = append(others, d)
		}
	}
	params := map[string]any{
		"domain":    primary,
		"website":   primary,
		"method":    "http",
		"apply":     "yes",
		"http_mode": httpMode,
	}
	if len(others) > 0 {
		params["other_domains"] = strings.Join(others, ",")
	}
	return core.Step{
		Capability: "cert.issue",
		Summary:    fmt.Sprintf("在目标服务器 %s 为 %s 申请自动续签证书并开启 HTTPS（%s）", serverName, primary, httpMode),
		Params:     params,
	}
}

func buildCutoverStep(cut MigrationCutoverInfo, include *bool) (stagedMigrationStep, bool) {
	want := cut.Detected && cut.Capability != ""
	if include != nil {
		want = *include && cut.Detected && cut.Capability != ""
	}
	if !want {
		return stagedMigrationStep{}, false
	}
	target := strings.TrimSpace(cut.TargetOrigin)
	if target == "" {
		return stagedMigrationStep{}, false
	}
	recType := "CNAME"
	if ip := net.ParseIP(target); ip != nil {
		if ip.To4() != nil {
			recType = "A"
		} else {
			recType = "AAAA"
		}
	}

	switch cut.Provider {
	case "edgeone":
		params := map[string]any{
			"domain": cut.Subdomain, // stores full accelerated domain for EdgeOne
			"origin": target,
		}
		return stagedMigrationStep{
			stage:      "traffic_cutover",
			stageLabel: "3. 边缘/DNS 切流与秒级回滚快照",
			step: core.Step{
				Capability: "eo.origin.set",
				Summary:    fmt.Sprintf("将腾讯云 EdgeOne 加速域名 %s 回源地址从 %s 切换至 %s（支持一键回滚原源站）", cut.Subdomain, orDash(cut.CurrentOrigin), target),
				Params:     params,
			},
		}, true

	case "cloudflare":
		prox := "off"
		if cut.Proxied {
			prox = "on"
		}
		return stagedMigrationStep{
			stage:      "traffic_cutover",
			stageLabel: "3. 边缘/DNS 切流与秒级回滚快照",
			step: core.Step{
				Capability: "cf.dns.record.set",
				Summary:    fmt.Sprintf("将 Cloudflare 域名 %s（%s）指向新源站 %s（%s，支持一键撤销回旧源站）", cut.ZoneName, cut.Subdomain, target, map[bool]string{true: "保持橙云代理", false: "灰云直连"}[cut.Proxied]),
				Params: map[string]any{
					"domain":    cut.ZoneName,
					"subdomain": cut.Subdomain,
					"type":      recType,
					"value":     target,
					"proxied":   prox,
				},
			},
		}, true

	case "dnspod":
		return stagedMigrationStep{
			stage:      "traffic_cutover",
			stageLabel: "3. 边缘/DNS 切流与秒级回滚快照",
			step: core.Step{
				Capability: "dns.record.set",
				Summary:    fmt.Sprintf("将腾讯云 DNSPod 解析 %s（主机记录 %s）切换至目标机 %s（支持一键撤销恢复旧解析）", cut.ZoneName, cut.Subdomain, target),
				Params: map[string]any{
					"domain":    cut.ZoneName,
					"subdomain": cut.Subdomain,
					"type":      recType,
					"value":     target,
				},
			},
		}, true

	case "alidns":
		return stagedMigrationStep{
			stage:      "traffic_cutover",
			stageLabel: "3. 边缘/DNS 切流与秒级回滚快照",
			step: core.Step{
				Capability: "aliyun.dns.record.set",
				Summary:    fmt.Sprintf("将阿里云云解析 %s（主机记录 %s）切换至目标机 %s（支持一键撤销恢复旧解析）", cut.ZoneName, cut.Subdomain, target),
				Params: map[string]any{
					"domain":    cut.ZoneName,
					"subdomain": cut.Subdomain,
					"type":      recType,
					"value":     target,
				},
			},
		}, true
	}
	return stagedMigrationStep{}, false
}

func (a *App) inspectMigrationCutover(ctx context.Context, domain string, dstSv store.Server, pf *MigrationPreflight, addCheck func(code, level, title, detail string)) {
	targetAddr := strings.TrimSpace(dstSv.Host)
	if ip := net.ParseIP(targetAddr); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		addCheck("TARGET_PRIVATE_IP", "warn",
			fmt.Sprintf("目标服务器 %s 的连接地址 %s 为内网/本机地址", dstSv.Name, targetAddr),
			"公网 DNS / CDN 无法直接回源到内网地址，已自动跳过公网切流步骤；建站完成后请手动确认公网回源 IP。")
		return
	}

	// 1. Check Tencent EdgeOne first (since DNSPod CNAME points to EdgeOne, switching EdgeOne origin is zero-TTL!).
	if tc := a.tencentClient(); tc != nil {
		cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		if zones, err := tc.Zones(cctx); err == nil {
			for _, z := range zones {
				if z.Paused || z.Status == "initializing" {
					continue
				}
				zn := strings.ToLower(z.ZoneName)
				if domain != zn && !strings.HasSuffix(domain, "."+zn) {
					continue
				}
				if ads, aErr := tc.AccelerationDomains(cctx, z.ZoneID, ""); aErr == nil {
					for _, ad := range ads {
						if strings.EqualFold(ad.DomainName, domain) && ad.DomainStatus != "offline" {
							cancel()
							pf.Cutover = MigrationCutoverInfo{
								Detected:       true,
								Provider:       "edgeone",
								ProviderLabel:  "腾讯云 EdgeOne",
								ZoneName:       z.ZoneName,
								Subdomain:      ad.DomainName,
								CurrentOrigin:  ad.OriginDetail.Origin,
								TargetOrigin:   targetAddr,
								Proxied:        true,
								SSLMode:        strings.ToUpper(ad.OriginProtocol),
								Capability:     "eo.origin.set",
								RollbackMethod: fmt.Sprintf("一键撤销 eo.origin.set 即可秒级切回原源站 %s（无需等待本地 DNS TTL 过期）", orDash(ad.OriginDetail.Origin)),
							}
							addCheck("CUTOVER_EDGEONE", "ok",
								fmt.Sprintf("识别到腾讯云 EdgeOne 加速域名（当前回源 %s）", orDash(ad.OriginDetail.Origin)),
								"切流将直接通过 EdgeOne 修改回源 IP，全球边缘节点几十秒内无感生效，不受客户端 DNS 缓存影响，且支持一键秒级回滚。")
							return
						}
					}
				}
			}
		}
		cancel()
	}

	// 2. Check Cloudflare Zone & DNS records.
	if cf := a.cloudflareClient(); cf != nil {
		cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		if z, ok, err := cf.ZoneByDomain(cctx, domain); err == nil && ok {
			sub := cloudflare.Subdomain(domain, z.Name)
			sslMode := ""
			if ssl, sErr := cf.ZoneSSLSettings(cctx, z.ID); sErr == nil {
				sslMode = ssl.SSL
			}
			curVal := ""
			proxied := true
			if recs, rErr := cf.RecordsForZone(cctx, z.ID, z.Name); rErr == nil {
				for _, r := range recs {
					if strings.EqualFold(r.Name, domain) && (r.Type == "A" || r.Type == "AAAA" || r.Type == "CNAME") {
						curVal = r.Content
						proxied = r.Proxied
						break
					}
				}
			}
			cancel()
			pf.Cutover = MigrationCutoverInfo{
				Detected:       true,
				Provider:       "cloudflare",
				ProviderLabel:  "Cloudflare",
				ZoneName:       z.Name,
				Subdomain:      sub,
				CurrentOrigin:  curVal,
				TargetOrigin:   targetAddr,
				Proxied:        proxied,
				SSLMode:        sslMode,
				Capability:     "cf.dns.record.set",
				RollbackMethod: fmt.Sprintf("一键撤销 cf.dns.record.set 即可恢复原解析 %s 与原橙云/灰云状态", orDash(curVal)),
			}
			addCheck("CUTOVER_CLOUDFLARE", "ok",
				fmt.Sprintf("识别到 Cloudflare 托管站点 %s（SSL 模式：%s）", z.Name, orDash(sslMode)),
				fmt.Sprintf("当前记录指向 %s（%s）；切流步骤将原地更新为 %s 并自动保存回滚快照。",
					orDash(curVal), map[bool]string{true: "橙云代理", false: "灰云直连"}[proxied], targetAddr))
			return
		}
		cancel()
	}

	// 3. Check Tencent DNSPod.
	if tc := a.tencentClient(); tc != nil {
		cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		if ds, err := tc.Domains(cctx); err == nil {
			var bestZone string
			for _, d := range ds {
				dn := strings.ToLower(d.Name)
				if (domain == dn || strings.HasSuffix(domain, "."+dn)) && len(dn) > len(bestZone) {
					bestZone = d.Name
				}
			}
			if bestZone != "" {
				sub := "@"
				if !strings.EqualFold(domain, bestZone) {
					sub = strings.TrimSuffix(domain, "."+strings.ToLower(bestZone))
				}
				curVal := ""
				if recs, rErr := tc.Records(cctx, bestZone, sub); rErr == nil {
					for _, r := range recs {
						if r.Status != "DISABLE" && (r.Type == "A" || r.Type == "AAAA" || r.Type == "CNAME") {
							curVal = r.Value
							break
						}
					}
				}
				cancel()
				pf.Cutover = MigrationCutoverInfo{
					Detected:       true,
					Provider:       "dnspod",
					ProviderLabel:  "腾讯云 DNSPod",
					ZoneName:       bestZone,
					Subdomain:      sub,
					CurrentOrigin:  curVal,
					TargetOrigin:   targetAddr,
					Capability:     "dns.record.set",
					RollbackMethod: fmt.Sprintf("一键撤销 dns.record.set 即可恢复原解析记录 %s", orDash(curVal)),
				}
				addCheck("CUTOVER_DNSPOD", "ok",
					fmt.Sprintf("识别到腾讯云 DNSPod 域名 %s（当前指向 %s）", bestZone, orDash(curVal)),
					"切流步骤将原地替换主机记录解析，建议切流前可先把 TTL 调低；执行后支持一键回滚。")
				return
			}
		}
		cancel()
	}

	// 4. Check Aliyun DNS.
	if ac := a.aliyunClient(); ac != nil {
		cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		if ds, err := ac.Domains(cctx); err == nil {
			var bestZone string
			for _, d := range ds {
				dn := strings.ToLower(d.Name)
				if (domain == dn || strings.HasSuffix(domain, "."+dn)) && len(dn) > len(bestZone) {
					bestZone = d.Name
				}
			}
			if bestZone != "" {
				sub := "@"
				if !strings.EqualFold(domain, bestZone) {
					sub = strings.TrimSuffix(domain, "."+strings.ToLower(bestZone))
				}
				curVal := ""
				if recs, rErr := ac.Records(cctx, bestZone); rErr == nil {
					for _, r := range recs {
						if strings.EqualFold(r.Name, sub) && r.Status != "disabled" && (r.Type == "A" || r.Type == "AAAA" || r.Type == "CNAME") {
							curVal = r.Value
							break
						}
					}
				}
				cancel()
				pf.Cutover = MigrationCutoverInfo{
					Detected:       true,
					Provider:       "alidns",
					ProviderLabel:  "阿里云云解析",
					ZoneName:       bestZone,
					Subdomain:      sub,
					CurrentOrigin:  curVal,
					TargetOrigin:   targetAddr,
					Capability:     "aliyun.dns.record.set",
					RollbackMethod: fmt.Sprintf("一键撤销 aliyun.dns.record.set 即可恢复原解析记录 %s", orDash(curVal)),
				}
				addCheck("CUTOVER_ALIDNS", "ok",
					fmt.Sprintf("识别到阿里云云解析域名 %s（当前指向 %s）", bestZone, orDash(curVal)),
					"切流步骤将原地替换主机记录解析，执行后支持一键回滚。")
				return
			}
		}
		cancel()
	}

	addCheck("CUTOVER_MANUAL_DNS", "info",
		"未在已连接的云账号中找到该域名的 DNS / CDN 托管记录",
		fmt.Sprintf("仍可自动生成目标 1Panel 建站与证书清单；目标站点就绪后，请到域名所在 DNS 服务商将 %s 指向 %s（或先在「设置」连接 Cloudflare / 腾讯云 / 阿里云）。", domain, targetAddr))
}
