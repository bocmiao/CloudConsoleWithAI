// Package mcp exposes strictly read-only Miao Panel diagnostics and status
// tools over the Model Context Protocol (MCP) JSON-RPC 2.0 stdio transport.
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/profile"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

const defaultProtocolVersion = "2024-11-05"

const maxMessageBytes = 4 << 20

const errParse = -32700
const errInvalidRequest = -32600
const errMethodNotFound = -32601
const errInvalidParams = -32602

// Server speaks MCP JSON-RPC 2.0 over stdio for read-only inspection.
type Server struct {
	app     *app.App
	version string
}

// New creates a read-only MCP server backed by a.
func New(a *app.App, version string) *Server {
	if version == "" {
		version = "dev"
	}
	return &Server{app: a, version: version}
}

type rpcRequest struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id,omitempty"`
	Method  string           `json:"method"`
	Params  json.RawMessage  `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type initializeParams struct {
	ProtocolVersion string `json:"protocolVersion"`
}

type initializeResult struct {
	ProtocolVersion string         `json:"protocolVersion"`
	Capabilities    map[string]any `json:"capabilities"`
	ServerInfo      serverInfo     `json:"serverInfo"`
	Instructions    string         `json:"instructions"`
}

type serverInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type toolAnnotations struct {
	Title           string `json:"title,omitempty"`
	ReadOnlyHint    bool   `json:"readOnlyHint"`
	DestructiveHint bool   `json:"destructiveHint"`
	IdempotentHint  bool   `json:"idempotentHint"`
}

type toolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations toolAnnotations `json:"annotations"`
}

type callToolParams struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

type contentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type callToolResult struct {
	Content []contentBlock `json:"content"`
	IsError bool           `json:"isError,omitempty"`
}

// Serve processes JSON-RPC 2.0 messages from r and writes single-line
// JSON-RPC responses to w until EOF or ctx cancellation.
func (s *Server) Serve(ctx context.Context, r io.Reader, w io.Writer) error {
	br := bufio.NewReader(r)
	var mu sync.Mutex
	writeResp := func(resp rpcResponse) error {
		data, err := json.Marshal(resp)
		if err != nil {
			return err
		}
		data = append(data, '\n')
		mu.Lock()
		defer mu.Unlock()
		_, err = w.Write(data)
		return err
	}

	for {
		select {
		case <-ctx.Done():
			return nil
		default:
		}
		payload, err := readFrame(br)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if len(bytes.TrimSpace(payload)) == 0 {
			continue
		}
		resp, ok := s.handleMessage(ctx, payload)
		if !ok {
			continue
		}
		if err := writeResp(resp); err != nil {
			return err
		}
	}
}

func readFrame(br *bufio.Reader) ([]byte, error) {
	for {
		line, err := readBoundedLine(br, maxMessageBytes)
		if err != nil {
			if len(bytes.TrimSpace(line)) > 0 {
				return bytes.TrimSpace(line), nil
			}
			return nil, err
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}
		lower := strings.ToLower(string(trimmed))
		if !strings.HasPrefix(lower, "content-length:") {
			return trimmed, nil
		}
		rawLen := strings.TrimSpace(string(trimmed[len("content-length:"):]))
		n, parseErr := strconv.Atoi(rawLen)
		if parseErr != nil || n < 0 || n > maxMessageBytes {
			return nil, fmt.Errorf("invalid Content-Length: %q", rawLen)
		}
		for {
			hdr, hdrErr := readBoundedLine(br, 4096)
			if hdrErr != nil {
				return nil, hdrErr
			}
			if len(bytes.TrimSpace(hdr)) == 0 {
				break
			}
		}
		body := make([]byte, n)
		if _, err := io.ReadFull(br, body); err != nil {
			return nil, err
		}
		return body, nil
	}
}

func readBoundedLine(br *bufio.Reader, limit int) ([]byte, error) {
	var buf []byte
	for {
		part, isPrefix, err := br.ReadLine()
		buf = append(buf, part...)
		if len(buf) > limit {
			return nil, errors.New("MCP message exceeds 4 MiB limit")
		}
		if err != nil {
			return buf, err
		}
		if !isPrefix {
			return buf, nil
		}
	}
}

func (s *Server) handleMessage(ctx context.Context, payload []byte) (rpcResponse, bool) {
	nullID := json.RawMessage("null")
	var req rpcRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		return errorResp(nullID, errParse, "Parse error"), true
	}
	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		id := nullID
		if req.ID != nil {
			id = *req.ID
		}
		return errorResp(id, errInvalidRequest, "Invalid Request"), true
	}
	if req.ID == nil {
		// Notifications (such as notifications/initialized) never receive a reply.
		return rpcResponse{}, false
	}
	id := *req.ID
	if len(bytes.TrimSpace(id)) == 0 {
		id = nullID
	}

	switch req.Method {
	case "initialize":
		var p initializeParams
		if len(bytes.TrimSpace(req.Params)) > 0 {
			if err := json.Unmarshal(req.Params, &p); err != nil {
				return errorResp(id, errInvalidParams, "Invalid initialize params"), true
			}
		}
		pv := negotiateVersion(p.ProtocolVersion)
		res := initializeResult{
			ProtocolVersion: pv,
			Capabilities:    map[string]any{"tools": map[string]any{}},
			ServerInfo:      serverInfo{Name: "miaopanel", Version: s.version},
			Instructions:    "Miao Panel 只读诊断 MCP 服务：仅提供服务器、网站、SSL 证书、监控告警、Baize 流量、Cloudflare 边缘状态、跨云安全巡检与跨面板站点迁移预检的只读查询，不执行任何写入或远程变更命令。",
		}
		return okResp(id, res), true

	case "ping":
		return okResp(id, map[string]any{}), true

	case "tools/list":
		return okResp(id, map[string]any{"tools": toolCatalog()}), true

	case "tools/call":
		var p callToolParams
		if err := json.Unmarshal(req.Params, &p); err != nil || strings.TrimSpace(p.Name) == "" {
			return errorResp(id, errInvalidParams, "Invalid tools/call params"), true
		}
		res, rpcErr := s.dispatchTool(ctx, p.Name, p.Arguments)
		if rpcErr != nil {
			return rpcResponse{JSONRPC: "2.0", ID: id, Error: rpcErr}, true
		}
		return okResp(id, res), true

	default:
		return errorResp(id, errMethodNotFound, "Method not found: "+req.Method), true
	}
}

func negotiateVersion(requested string) string {
	switch requested {
	case "2024-11-05", "2025-03-26", "2025-06-18":
		return requested
	default:
		return defaultProtocolVersion
	}
}

func okResp(id json.RawMessage, result any) rpcResponse {
	return rpcResponse{JSONRPC: "2.0", ID: id, Result: result}
}

func errorResp(id json.RawMessage, code int, msg string) rpcResponse {
	return rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: msg}}
}

func readOnlyNote(title string) toolAnnotations {
	return toolAnnotations{
		Title:           title,
		ReadOnlyHint:    true,
		DestructiveHint: false,
		IdempotentHint:  true,
	}
}

func schemaObj(props map[string]any, required ...string) map[string]any {
	m := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		m["required"] = required
	}
	return m
}

func schemaProp(typ, desc string) map[string]any {
	return map[string]any{"type": typ, "description": desc}
}

func toolCatalog() []toolDef {
	return []toolDef{
		{
			Name:        "list_servers",
			Description: "列出 Miao Panel 管理的服务器列表、环境类型（1Panel/宝塔/Linux）、最近监控指标（CPU/内存/磁盘）与健康检查发现的问题（只读，不含密码或密钥）。",
			InputSchema: schemaObj(map[string]any{
				"include_profile": schemaProp("boolean", "为 true 时附带最近一次环境识别的操作系统、负载、内存、磁盘和体检问题详情"),
			}),
			Annotations: readOnlyNote("服务器列表与状态"),
		},
		{
			Name:        "get_overview_status",
			Description: "获取 Miao Panel 全局总览，包括服务器状态汇总、今日访问流量、证书到期概览、高风险 IP 统计、待处理事项与最近变更记录摘要。",
			InputSchema: schemaObj(map[string]any{}),
			Annotations: readOnlyNote("全局总览状态"),
		},
		{
			Name:        "list_websites",
			Description: "列出各服务器上的网站清单、运行状态、HTTPS 配置及证书剩余天数（只读）。",
			InputSchema: schemaObj(map[string]any{
				"server_id":   schemaProp("integer", "可选服务器 ID；0 或省略表示查询全部服务器"),
				"cached_only": schemaProp("boolean", "为 true 时仅读取本地已保存的环境识别站点列表，不发起远程面板请求"),
			}),
			Annotations: readOnlyNote("网站列表与 HTTPS 状态"),
		},
		{
			Name:        "list_certificates",
			Description: "列出所有已知的 SSL/HTTPS 证书、域名覆盖范围、到期时间、剩余天数与自动续签状态，支持筛选即将到期或异常的证书。",
			InputSchema: schemaObj(map[string]any{
				"only_attention": schemaProp("boolean", "为 true 时仅返回即将到期、已过期或续签异常（warn/crit）的证书"),
				"refresh":        schemaProp("boolean", "为 true 时立即重新检查证书状态；默认优先读取已缓存的证书概览"),
			}),
			Annotations: readOnlyNote("SSL 证书到期状态"),
		},
		{
			Name:        "get_recent_alerts",
			Description: "读取最近的监控告警事件（网站不可达、服务器离线、磁盘/内存/CPU 过高）以及通知中心的提醒和日报。",
			InputSchema: schemaObj(map[string]any{
				"limit":               schemaProp("integer", "返回记录上限（1-100，默认 20）"),
				"only_open_incidents": schemaProp("boolean", "为 true 时监控故障仅返回当前尚未恢复的事件"),
			}),
			Annotations: readOnlyNote("监控故障与通知提醒"),
		},
		{
			Name:        "query_baize_summary",
			Description: "查询已连接的 Baize 站点流量统计摘要（最近 1、7 或 30 天的 PV、UV、会话、跳出率、热门页面与来源渠道，不暴露任何 Token）。",
			InputSchema: schemaObj(map[string]any{
				"days": schemaProp("integer", "查询时间范围（天数）：仅支持 1、7 或 30，默认 7"),
			}),
			Annotations: readOnlyNote("Baize 流量分析摘要"),
		},
		{
			Name:        "list_cloudflare_zones",
			Description: "列出已连接 Cloudflare 账号下的站点（Zone）、接入状态、NS、套餐、SSL/TLS 加密模式（off/flexible/full/strict）、始终使用 HTTPS、最低 TLS 版本与橙云代理记录统计（只读，不暴露任何 API Token）。",
			InputSchema: schemaObj(map[string]any{
				"domain": schemaProp("string", "可选域名筛选，例如 example.com"),
			}),
			Annotations: readOnlyNote("Cloudflare 站点与 SSL 态势"),
		},
		{
			Name:        "inspect_cloudflare_dns",
			Description: "查询指定 Cloudflare 站点的 DNS 解析记录、橙云代理（proxied）与灰云直连状态、TTL 以及关联的 Miao Panel 源站服务器（只读）。",
			InputSchema: schemaObj(map[string]any{
				"domain":         schemaProp("string", "要查询的站点域名或子域名，例如 example.com"),
				"subdomain":      schemaProp("string", "可选主机记录筛选，例如 blog 或 @"),
				"only_unproxied": schemaProp("boolean", "为 true 时仅返回未开启橙云代理（灰云直连）的记录"),
			}, "domain"),
			Annotations: readOnlyNote("Cloudflare DNS 解析检查"),
		},
		{
			Name:        "list_cloudflare_waf_rules",
			Description: "列出 Cloudflare 站点上的 WAF IP 访问控制规则（封禁、托管挑战、JS 挑战、白名单），标出由 Miao Panel 管理的封禁规则（只读）。",
			InputSchema: schemaObj(map[string]any{
				"domain": schemaProp("string", "可选站点域名；省略时查询全部 Cloudflare 站点"),
				"mode":   schemaProp("string", "可选规则动作筛选：block、managed_challenge、js_challenge、challenge、whitelist"),
			}),
			Annotations: readOnlyNote("Cloudflare WAF 访问规则"),
		},
		{
			Name:        "audit_cross_cloud_posture",
			Description: "执行跨云 SSL / DNS / WAF / Real-IP 联合诊断（只读）：关联 Cloudflare、腾讯云 EdgeOne/DNSPod/云防火墙、阿里云 DNS/安全组与 1Panel/宝塔/Linux 源站配置，自动识别 Flexible 重定向死循环、伪 HTTPS 明文回源、Strict 源站证书失效（525/526）、灰云源站 IP 泄露、Nginx 真实 IP 缺失或可伪造、回源端口被云防火墙拦截（522）等隐患及修复建议。",
			InputSchema: schemaObj(map[string]any{
				"domain":        schemaProp("string", "可选域名筛选；省略时检查全部已接入站点"),
				"only_problems": schemaProp("boolean", "为 true 时仅返回 warn 和 crit 级别问题"),
			}),
			Annotations: readOnlyNote("跨云 SSL/DNS/WAF 联合巡检"),
		},
		{
			Name:        "preview_site_migration",
			Description: "跨面板/跨服务器站点无痛迁移只读预检（如宝塔 → 1Panel 或 1Panel → 1Panel）：检查源站配置（域名、PHP/反代类型、伪静态、HTTPS 证书、数据库依赖）、目标 1Panel 环境（OpenResty、已有站点与证书、磁盘空间）及 DNS/CDN 切流路径（EdgeOne、Cloudflare、DNSPod、阿里云解析），输出风险检查、冒烟验证命令与分阶段切流回滚方案预览（只读，不创建或执行任何修改）。",
			InputSchema: schemaObj(map[string]any{
				"source_server_id": schemaProp("integer", "源服务器 ID（宝塔、1Panel 或 Linux 服务器）"),
				"target_server_id": schemaProp("integer", "目标 1Panel 服务器 ID"),
				"domain":           schemaProp("string", "要迁移的站点域名，例如 blog.example.com"),
				"target_type":      schemaProp("string", "可选目标站点类型：auto（默认自动匹配）、proxy（反向代理）或 static（静态网站）"),
				"target_proxy":     schemaProp("string", "可选目标反向代理后端地址，例如 http://127.0.0.1:8090"),
			}, "source_server_id", "target_server_id", "domain"),
			Annotations: readOnlyNote("跨机站点迁移只读预检"),
		},
	}
}

func decodeArgs(raw json.RawMessage, dst any) *rpcError {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return &rpcError{Code: errInvalidParams, Message: "Invalid tool arguments: " + err.Error()}
	}
	return nil
}

func jsonTextResult(v any) callToolResult {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return toolErrResult("序列化结果失败：" + err.Error())
	}
	return callToolResult{
		Content: []contentBlock{{Type: "text", Text: string(data)}},
	}
}

func toolErrResult(msg string) callToolResult {
	return callToolResult{
		Content: []contentBlock{{Type: "text", Text: msg}},
		IsError: true,
	}
}

func (s *Server) dispatchTool(ctx context.Context, name string, rawArgs json.RawMessage) (callToolResult, *rpcError) {
	switch name {
	case "list_servers":
		var args struct {
			IncludeProfile bool `json:"include_profile"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.listServers(args.IncludeProfile)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "get_overview_status":
		var args struct{}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.getOverviewStatus(ctx)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "list_websites":
		var args struct {
			ServerID   int64 `json:"server_id"`
			CachedOnly bool  `json:"cached_only"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.listWebsites(ctx, args.ServerID, args.CachedOnly)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "list_certificates":
		var args struct {
			OnlyAttention bool `json:"only_attention"`
			Refresh       bool `json:"refresh"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.listCertificates(ctx, args.OnlyAttention, args.Refresh)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "get_recent_alerts":
		var args struct {
			Limit             int  `json:"limit"`
			OnlyOpenIncidents bool `json:"only_open_incidents"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.getRecentAlerts(args.Limit, args.OnlyOpenIncidents)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "query_baize_summary":
		var args struct {
			Days int `json:"days"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.queryBaizeSummary(ctx, args.Days)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "list_cloudflare_zones":
		var args struct {
			Domain string `json:"domain"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.listCloudflareZones(ctx, args.Domain)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "inspect_cloudflare_dns":
		var args struct {
			Domain        string `json:"domain"`
			Subdomain     string `json:"subdomain"`
			OnlyUnproxied bool   `json:"only_unproxied"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		if strings.TrimSpace(args.Domain) == "" {
			return callToolResult{}, &rpcError{Code: errInvalidParams, Message: "Missing required argument: domain"}
		}
		res, err := s.inspectCloudflareDNS(ctx, args.Domain, args.Subdomain, args.OnlyUnproxied)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "list_cloudflare_waf_rules":
		var args struct {
			Domain string `json:"domain"`
			Mode   string `json:"mode"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.listCloudflareWAFRules(ctx, args.Domain, args.Mode)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "audit_cross_cloud_posture":
		var args struct {
			Domain       string `json:"domain"`
			OnlyProblems bool   `json:"only_problems"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		res, err := s.auditCrossCloudPosture(ctx, args.Domain, args.OnlyProblems)
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	case "preview_site_migration":
		var args struct {
			SourceServerID int64  `json:"source_server_id"`
			TargetServerID int64  `json:"target_server_id"`
			Domain         string `json:"domain"`
			TargetType     string `json:"target_type"`
			TargetProxy    string `json:"target_proxy"`
		}
		if err := decodeArgs(rawArgs, &args); err != nil {
			return callToolResult{}, err
		}
		if args.SourceServerID <= 0 || args.TargetServerID <= 0 || strings.TrimSpace(args.Domain) == "" {
			return callToolResult{}, &rpcError{Code: errInvalidParams, Message: "Missing required arguments: source_server_id, target_server_id, domain"}
		}
		tctx, cancel := context.WithTimeout(ctx, 35*time.Second)
		defer cancel()
		res, err := s.app.PreviewSiteMigration(tctx, app.SiteMigrationRequest{
			SourceServerID: args.SourceServerID,
			TargetServerID: args.TargetServerID,
			Domain:         args.Domain,
			TargetType:     args.TargetType,
			TargetProxy:    args.TargetProxy,
			DryRun:         true,
		})
		if err != nil {
			return toolErrResult(err.Error()), nil
		}
		return jsonTextResult(res), nil

	default:
		return callToolResult{}, &rpcError{Code: errInvalidParams, Message: "Unknown tool: " + name}
	}
}

type serverProfileSummary struct {
	OS        string            `json:"os,omitempty"`
	Kernel    string            `json:"kernel,omitempty"`
	CPUCores  int               `json:"cpuCores,omitempty"`
	Load      string            `json:"load,omitempty"`
	WebServer string            `json:"webServer,omitempty"`
	Memory    profile.Memory    `json:"memory"`
	Disks     []profile.Disk    `json:"disks,omitempty"`
	Websites  []string          `json:"websites,omitempty"`
	Databases []string          `json:"databases,omitempty"`
	Findings  []profile.Finding `json:"findings,omitempty"`
}

type serverItem struct {
	ID         int64                 `json:"id"`
	Name       string                `json:"name"`
	Host       string                `json:"host"`
	Port       int                   `json:"port"`
	Username   string                `json:"username"`
	AuthKind   string                `json:"authKind"`
	Adapter    string                `json:"adapter"`
	Region     string                `json:"region,omitempty"`
	InstanceID string                `json:"instanceId,omitempty"`
	ProfiledAt string                `json:"profiledAt,omitempty"`
	Level      string                `json:"level"`
	Note       string                `json:"note,omitempty"`
	CPUPct     *int                  `json:"cpuPct,omitempty"`
	MemPct     *int                  `json:"memPct,omitempty"`
	DiskPct    *int                  `json:"diskPct,omitempty"`
	SampledAt  string                `json:"sampledAt,omitempty"`
	Profile    *serverProfileSummary `json:"profile,omitempty"`
}

func (s *Server) listServers(includeProfile bool) (map[string]any, error) {
	servers, err := s.app.Store.ListServers()
	if err != nil {
		return nil, err
	}
	since := time.Now().Add(-10 * time.Minute).UTC().Format(time.RFC3339)
	items := make([]serverItem, 0, len(servers))
	for _, sv := range servers {
		it := serverItem{
			ID:         sv.ID,
			Name:       sv.Name,
			Host:       sv.Host,
			Port:       sv.Port,
			Username:   sv.Username,
			AuthKind:   sv.AuthKind,
			Adapter:    sv.Adapter,
			Region:     sv.Region,
			InstanceID: sv.InstanceID,
			ProfiledAt: sv.ProfiledAt,
			Level:      "unknown",
		}
		raw, at, profErr := s.app.Store.GetProfile(sv.ID)
		if profErr == nil && strings.TrimSpace(raw) != "" {
			it.ProfiledAt = at
			p := profile.Parse(raw)
			it.Level = "ok"
			if p.Memory.TotalMB > 0 {
				v := (p.Memory.TotalMB - p.Memory.AvailableMB) * 100 / p.Memory.TotalMB
				it.MemPct = &v
			}
			for _, d := range p.Disks {
				if d.Mount == "/" {
					v := d.UsePct
					it.DiskPct = &v
				}
			}
			if f := strings.Fields(p.Load); len(f) > 0 && p.CPUCores > 0 {
				if l, parseErr := strconv.ParseFloat(f[0], 64); parseErr == nil {
					v := min(int(l*100/float64(p.CPUCores)), 100)
					it.CPUPct = &v
				}
			}
			for _, fd := range p.Findings {
				switch {
				case fd.Level == "danger":
					it.Level = "crit"
					it.Note = fd.Title
				case fd.Level == "warn" && it.Level == "ok":
					it.Level = "warn"
					it.Note = fd.Title
				}
			}
			if it.DiskPct != nil && *it.DiskPct >= 85 && it.Level == "ok" {
				it.Level = "warn"
				it.Note = fmt.Sprintf("磁盘已用 %d%%", *it.DiskPct)
			}
			if it.MemPct != nil && *it.MemPct >= 90 && it.Level == "ok" {
				it.Level = "warn"
				it.Note = fmt.Sprintf("内存已用 %d%%", *it.MemPct)
			}
			if includeProfile {
				it.Profile = &serverProfileSummary{
					OS:        p.OS,
					Kernel:    p.Kernel,
					CPUCores:  p.CPUCores,
					Load:      p.Load,
					WebServer: p.WebServer,
					Memory:    p.Memory,
					Disks:     p.Disks,
					Websites:  p.Websites,
					Databases: p.Databases,
					Findings:  p.Findings,
				}
			}
		} else {
			it.Note = "尚未识别服务器环境"
		}
		if samples, sErr := s.app.Store.ServerSamples(sv.ID, since); sErr == nil && len(samples) > 0 {
			last := samples[len(samples)-1]
			it.SampledAt = last.At
			if last.OK {
				cpu := int(last.CPU + 0.5)
				mem := int(last.Mem + 0.5)
				disk := int(last.Disk + 0.5)
				it.CPUPct = &cpu
				it.MemPct = &mem
				it.DiskPct = &disk
			} else if last.Error != "" {
				it.Level = "crit"
				it.Note = "监控采样失败：" + last.Error
			}
		}
		items = append(items, it)
	}
	return map[string]any{
		"count":   len(items),
		"servers": items,
	}, nil
}

type changeSummary struct {
	ID         int64  `json:"id"`
	StartedAt  string `json:"startedAt"`
	FinishedAt string `json:"finishedAt,omitempty"`
	ServerID   int64  `json:"serverId"`
	ServerName string `json:"serverName"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Status     string `json:"status"`
}

func (s *Server) getOverviewStatus(ctx context.Context) (map[string]any, error) {
	tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ov, err := s.app.Overview(tctx)
	if err != nil {
		return nil, err
	}
	changes := make([]changeSummary, 0, len(ov.Changes))
	for _, c := range ov.Changes {
		changes = append(changes, changeSummary{
			ID:         c.ID,
			StartedAt:  c.StartedAt,
			FinishedAt: c.FinishedAt,
			ServerID:   c.ServerID,
			ServerName: c.ServerName,
			Kind:       c.Kind,
			Title:      c.Title,
			Status:     c.Status,
		})
	}
	return map[string]any{
		"servers":  ov.Servers,
		"visits":   ov.Visits,
		"certs":    ov.Certs,
		"security": ov.Security,
		"todo":     ov.Todo,
		"pending":  ov.Pending,
		"unread":   ov.Unread,
		"changes":  changes,
	}, nil
}

type discoveredSiteGroup struct {
	ServerID   int64    `json:"serverId"`
	ServerName string   `json:"serverName"`
	Host       string   `json:"host"`
	Adapter    string   `json:"adapter"`
	WebServer  string   `json:"webServer,omitempty"`
	Websites   []string `json:"websites"`
}

func (s *Server) listWebsites(ctx context.Context, serverID int64, cachedOnly bool) (map[string]any, error) {
	servers, err := s.app.Store.ListServers()
	if err != nil {
		return nil, err
	}
	discovered := []discoveredSiteGroup{}
	hasPanel := false
	for _, sv := range servers {
		if serverID != 0 && sv.ID != serverID {
			continue
		}
		if sv.Adapter == "1panel" || sv.Adapter == "bt" {
			hasPanel = true
		}
		if raw, _, pErr := s.app.Store.GetProfile(sv.ID); pErr == nil && strings.TrimSpace(raw) != "" {
			p := profile.Parse(raw)
			sites := p.Websites
			if len(sites) == 0 && len(p.Panel.Websites) > 0 {
				sites = p.Panel.Websites
			}
			if len(sites) > 0 {
				discovered = append(discovered, discoveredSiteGroup{
					ServerID:   sv.ID,
					ServerName: sv.Name,
					Host:       sv.Host,
					Adapter:    sv.Adapter,
					WebServer:  p.WebServer,
					Websites:   sites,
				})
			}
		}
	}
	if cachedOnly || !hasPanel {
		return map[string]any{
			"cachedOnly": cachedOnly,
			"panelSites": []app.SiteServerView{},
			"discovered": discovered,
		}, nil
	}
	tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	wv, meta, err := s.app.WebsitesPage(tctx, serverID, app.PageLatest)
	if err != nil {
		return nil, err
	}
	checkedAt := ""
	if !meta.At.IsZero() {
		checkedAt = meta.At.UTC().Format(time.RFC3339)
	}
	return map[string]any{
		"checkedAt":  checkedAt,
		"refreshing": meta.Refreshing,
		"panelSites": wv.Servers,
		"discovered": discovered,
	}, nil
}

func (s *Server) listCertificates(ctx context.Context, onlyAttention, refresh bool) (map[string]any, error) {
	var ov app.CertOverview
	loaded := false
	if !refresh {
		if raw, err := s.app.Store.Setting("cert_overview"); err == nil && raw != "" {
			if json.Unmarshal([]byte(raw), &ov) == nil && ov.CheckedAt != "" {
				loaded = true
			}
		}
	}
	if !loaded {
		tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		var err error
		ov, err = s.app.Certificates(tctx, refresh)
		if err != nil {
			return nil, err
		}
	}
	entries := ov.Entries
	live := ov.Live
	if onlyAttention {
		filteredEntries := make([]app.CertEntry, 0)
		for _, e := range entries {
			if e.Level == "crit" || e.Level == "warn" {
				filteredEntries = append(filteredEntries, e)
			}
		}
		entries = filteredEntries

		filteredLive := make([]app.LiveCert, 0)
		for _, l := range live {
			if l.Level == "crit" || l.Level == "warn" {
				filteredLive = append(filteredLive, l)
			}
		}
		live = filteredLive
	}
	if entries == nil {
		entries = []app.CertEntry{}
	}
	if live == nil {
		live = []app.LiveCert{}
	}
	return map[string]any{
		"checkedAt":     ov.CheckedAt,
		"onlyAttention": onlyAttention,
		"count":         len(entries),
		"entries":       entries,
		"live":          live,
		"noHttps":       ov.NoHTTPS,
		"notes":         ov.Notes,
	}, nil
}

func (s *Server) getRecentAlerts(limit int, onlyOpenIncidents bool) (map[string]any, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	since := time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
	incidents, err := s.app.Store.Incidents(since, limit)
	if err != nil {
		return nil, err
	}
	if onlyOpenIncidents {
		open := make([]store.Incident, 0)
		for _, in := range incidents {
			if in.EndedAt == "" {
				open = append(open, in)
			}
		}
		incidents = open
	}
	nv := s.app.Notices()
	notices := nv.Notices
	if len(notices) > limit {
		notices = notices[:limit]
	}
	return map[string]any{
		"unreadNotices": nv.Unread,
		"openIncidents": countOpenIncidents(incidents),
		"incidents":     incidents,
		"notices":       notices,
	}, nil
}

func countOpenIncidents(list []store.Incident) int {
	n := 0
	for _, in := range list {
		if in.EndedAt == "" {
			n++
		}
	}
	return n
}

func (s *Server) queryBaizeSummary(ctx context.Context, days int) (map[string]any, error) {
	if days == 0 {
		days = 7
	}
	cfg, err := s.app.BaizeSettings()
	if err != nil {
		return nil, err
	}
	if cfg.SiteID == "" || !cfg.HasToken {
		return map[string]any{
			"configured": false,
			"message":    "尚未连接 Baize 站点：可在 Miao Panel「访问统计 → Baize 分析」填写实例地址、站点 ID 与只读 API Token。",
		}, nil
	}
	tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	report, err := s.app.BaizeStats(tctx, days)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"configured": true,
		"days":       days,
		"report":     report,
	}, nil
}

func (s *Server) listCloudflareZones(ctx context.Context, domain string) (map[string]any, error) {
	if !s.app.Cloudflare().Configured {
		return map[string]any{
			"configured": false,
			"count":      0,
			"zones":      []app.CloudflareZoneView{},
			"message":    "尚未配置 Cloudflare API Token：可在 Miao Panel「设置 → Cloudflare」填写 API Token。",
		}, nil
	}
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	zones, err := s.app.CloudflareZones(tctx, domain)
	if err != nil {
		return nil, err
	}
	if zones == nil {
		zones = []app.CloudflareZoneView{}
	}
	return map[string]any{
		"configured": true,
		"count":      len(zones),
		"zones":      zones,
	}, nil
}

func (s *Server) inspectCloudflareDNS(ctx context.Context, domain, subdomain string, onlyUnproxied bool) (map[string]any, error) {
	if !s.app.Cloudflare().Configured {
		return map[string]any{
			"configured": false,
			"domain":     domain,
			"count":      0,
			"records":    []app.CloudflareDNSItem{},
			"message":    "尚未配置 Cloudflare API Token：可在 Miao Panel「设置 → Cloudflare」填写 API Token。",
		}, nil
	}
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	view, err := s.app.CloudflareDNSInspect(tctx, domain, subdomain, onlyUnproxied)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"configured": true,
		"zoneId":     view.ZoneID,
		"zoneName":   view.ZoneName,
		"status":     view.Status,
		"count":      view.Count,
		"records":    view.Records,
	}, nil
}

func (s *Server) listCloudflareWAFRules(ctx context.Context, domain, mode string) (map[string]any, error) {
	if !s.app.Cloudflare().Configured {
		return map[string]any{
			"configured": false,
			"count":      0,
			"rules":      []app.CloudflareWAFRuleView{},
			"message":    "尚未配置 Cloudflare API Token：可在 Miao Panel「设置 → Cloudflare」填写 API Token。",
		}, nil
	}
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	rules, err := s.app.CloudflareWAFRules(tctx, domain, mode)
	if err != nil {
		return nil, err
	}
	if rules == nil {
		rules = []app.CloudflareWAFRuleView{}
	}
	return map[string]any{
		"configured": true,
		"count":      len(rules),
		"rules":      rules,
	}, nil
}

func (s *Server) auditCrossCloudPosture(ctx context.Context, domain string, onlyProblems bool) (app.CrossCloudAuditReport, error) {
	tctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	rep, err := s.app.AuditCrossCloud(tctx, domain)
	if err != nil {
		return app.CrossCloudAuditReport{}, err
	}
	if onlyProblems {
		filtered := make([]app.CrossCloudFinding, 0, len(rep.Findings))
		for _, fd := range rep.Findings {
			if fd.Severity != "info" {
				filtered = append(filtered, fd)
			}
		}
		rep.Findings = filtered
		rep.Summary.Info = 0
		rep.Summary.Total = len(filtered)
	}
	return rep, nil
}
