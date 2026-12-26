// Package cloudflare calls Cloudflare API v4 (Zones, DNS, SSL/TLS settings,
// Cache Purge, and WAF IP Access Rules) over standard net/http with zero
// external SDK dependencies.
package cloudflare

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultEndpoint is the Cloudflare API v4 base URL.
const DefaultEndpoint = "https://api.cloudflare.com/client/v4"

// Client holds a Cloudflare API Token. Keep Token out of logs and traces.
type Client struct {
	Token string
	// Endpoint overrides DefaultEndpoint; tests point it at cftest.Fake.
	Endpoint string
	// HTTP is the underlying HTTP client; defaults to a 30s timeout client.
	HTTP *http.Client
	// Trace, when set, records every API call (never the Bearer token).
	Trace func(method, path string, body []byte)
}

// New creates a Cloudflare API v4 client with the given Bearer token.
func New(token string) *Client {
	return &Client{
		Token:    strings.TrimSpace(token),
		Endpoint: DefaultEndpoint,
		HTTP:     &http.Client{Timeout: 30 * time.Second},
	}
}

// APIProblem is one item in Cloudflare's "errors" or "messages" array.
type APIProblem struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// ResultInfo carries Cloudflare's standard pagination metadata.
type ResultInfo struct {
	Page       int `json:"page"`
	PerPage    int `json:"per_page"`
	Count      int `json:"count"`
	TotalCount int `json:"total_count"`
	TotalPages int `json:"total_pages"`
}

type envelope struct {
	Success    bool            `json:"success"`
	Errors     []APIProblem    `json:"errors"`
	Messages   []APIProblem    `json:"messages"`
	Result     json.RawMessage `json:"result"`
	ResultInfo *ResultInfo     `json:"result_info"`
}

// APIError is an error returned by Cloudflare API v4.
type APIError struct {
	StatusCode int
	Method     string
	Path       string
	Errors     []APIProblem
}

func (e *APIError) Error() string { return friendlyError(e) }

// HasCode reports whether e contains the Cloudflare error code.
func (e *APIError) HasCode(code int) bool {
	for _, p := range e.Errors {
		if p.Code == code {
			return true
		}
	}
	return false
}

// IsCode reports whether err is a Cloudflare APIError containing code.
func IsCode(err error, code int) bool {
	var ae *APIError
	return errors.As(err, &ae) && ae.HasCode(code)
}

// IsNotFound reports whether err indicates the target resource no longer exists.
func IsNotFound(err error) bool {
	var ae *APIError
	if !errors.As(err, &ae) {
		return false
	}
	if ae.StatusCode == http.StatusNotFound {
		return true
	}
	for _, c := range []int{1002, 7003, 81044, 10002} {
		if ae.HasCode(c) {
			return true
		}
	}
	return false
}

func isAuthFailure(err error) bool {
	var ae *APIError
	if !errors.As(err, &ae) {
		return false
	}
	if ae.StatusCode == http.StatusUnauthorized || ae.StatusCode == http.StatusForbidden {
		return true
	}
	for _, c := range []int{1000, 6003, 6111, 9109, 10000} {
		if ae.HasCode(c) {
			return true
		}
	}
	return false
}

func neededPermission(method, path string) string {
	switch {
	case strings.Contains(path, "/dns_records"):
		if method == http.MethodGet {
			return "DNS:Read（或 DNS:Edit）"
		}
		return "DNS:Edit"
	case strings.Contains(path, "/purge_cache"):
		return "Cache Purge:Purge"
	case strings.Contains(path, "/firewall/access_rules"):
		if method == http.MethodGet {
			return "Firewall Services:Read（或 Firewall Services:Edit）"
		}
		return "Firewall Services:Edit"
	case strings.Contains(path, "/settings/") || strings.Contains(path, "/ssl/"):
		if method == http.MethodGet {
			return "Zone Settings:Read（或 Zone Settings:Edit）"
		}
		return "Zone Settings:Edit"
	default:
		return "Zone:Read"
	}
}

func friendlyError(e *APIError) string {
	var msgs []string
	var codes []string
	for _, p := range e.Errors {
		if p.Message != "" {
			msgs = append(msgs, p.Message)
		}
		if p.Code != 0 {
			codes = append(codes, fmt.Sprintf("%d", p.Code))
		}
	}
	detail := strings.Join(msgs, "；")
	codeSuffix := ""
	if len(codes) > 0 {
		codeSuffix = "（错误码 " + strings.Join(codes, ",") + "）"
	}

	switch {
	case e.HasCode(6003) || e.HasCode(6111) || e.HasCode(1000):
		return "Cloudflare API Token 无效或格式不对，请检查是否完整复制了 API Token（注意不是 Global API Key）" + codeSuffix
	case e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden || e.HasCode(10000) || e.HasCode(9109):
		perm := neededPermission(e.Method, e.Path)
		if detail != "" {
			return fmt.Sprintf("Cloudflare API Token 认证失败或缺少 %s 权限：%s%s。请在 Cloudflare 控制台 API Tokens 中确认已授予 Zone:Read、DNS:Edit、Zone Settings:Edit、Cache Purge:Purge、Firewall Services:Edit", perm, detail, codeSuffix)
		}
		return fmt.Sprintf("Cloudflare API Token 认证失败或缺少 %s 权限%s", perm, codeSuffix)
	case e.HasCode(81053) || e.HasCode(81057) || e.HasCode(81058):
		return fmt.Sprintf("Cloudflare DNS 记录冲突或已存在：%s%s", detail, codeSuffix)
	case e.HasCode(1094) || e.HasCode(1095) || e.HasCode(1112) || strings.Contains(strings.ToLower(detail), "enterprise"):
		return fmt.Sprintf("当前 Cloudflare 套餐不支持按目录前缀/主机名/Tag 清理缓存（仅 Enterprise 企业版支持），请改用指定完整 URL 或全站清理：%s%s", detail, codeSuffix)
	}
	if detail == "" {
		return fmt.Sprintf("Cloudflare 接口返回 HTTP %d（%s %s）", e.StatusCode, e.Method, e.Path)
	}
	return fmt.Sprintf("Cloudflare 返回错误：%s%s", detail, codeSuffix)
}

func (c *Client) do(ctx context.Context, method, path string, query url.Values, reqBody, out any) (*ResultInfo, error) {
	if strings.TrimSpace(c.Token) == "" {
		return nil, errors.New("未填写 Cloudflare API Token")
	}
	base := strings.TrimRight(c.Endpoint, "/")
	if base == "" {
		base = DefaultEndpoint
	}
	tracePath := path
	if len(query) > 0 {
		tracePath += "?" + query.Encode()
	}
	var bodyBytes []byte
	var bodyReader io.Reader
	if reqBody != nil {
		var err error
		bodyBytes, err = json.Marshal(reqBody)
		if err != nil {
			return nil, err
		}
		bodyReader = bytes.NewReader(bodyBytes)
	}
	if c.Trace != nil {
		c.Trace(method, tracePath, bodyBytes)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+tracePath, bodyReader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Accept", "application/json")
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("连不上 Cloudflare 接口：%w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		snippet := strings.TrimSpace(string(raw))
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return nil, fmt.Errorf("Cloudflare 返回了无法识别的内容（HTTP %d）：%s", resp.StatusCode, snippet)
	}
	if !env.Success || resp.StatusCode >= 400 {
		return env.ResultInfo, &APIError{
			StatusCode: resp.StatusCode,
			Method:     method,
			Path:       path,
			Errors:     env.Errors,
		}
	}
	if out != nil && len(env.Result) > 0 && string(bytes.TrimSpace(env.Result)) != "null" {
		if err := json.Unmarshal(env.Result, out); err != nil {
			return env.ResultInfo, fmt.Errorf("解析 Cloudflare 响应失败：%w", err)
		}
	}
	return env.ResultInfo, nil
}
