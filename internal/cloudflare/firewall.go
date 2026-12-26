package cloudflare

import (
	"context"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// AccessRuleConfig specifies the target and value of a Cloudflare WAF IP Access Rule.
type AccessRuleConfig struct {
	Target string `json:"target"` // ip, ip6, ip_range, asn, country
	Value  string `json:"value"`
}

// AccessRule is one Cloudflare WAF IP Access Rule on a zone.
type AccessRule struct {
	ID            string           `json:"id"`
	Mode          string           `json:"mode"` // block, managed_challenge, js_challenge, challenge, whitelist
	Configuration AccessRuleConfig `json:"configuration"`
	Notes         string           `json:"notes"`
	CreatedOn     string           `json:"created_on,omitempty"`
}

// TargetForIPOrCIDR normalizes an IP address or CIDR prefix into Cloudflare's
// WAF IP Access Rule target/value format:
//   - IPv4 or IPv4/32      -> ("ip", "1.2.3.4")
//   - IPv4/16 or IPv4/24   -> ("ip_range", "1.2.3.0/24")
//   - IPv6 or IPv6/128     -> ("ip6", "2001:db8::1")
//   - IPv6/32, /48, or /64 -> ("ip_range", "2001:db8::/32")
func TargetForIPOrCIDR(input string) (target, value string, err error) {
	s := strings.TrimSpace(input)
	if s == "" {
		return "", "", fmt.Errorf("IP 地址不能为空")
	}
	if !strings.Contains(s, "/") {
		addr, parseErr := netip.ParseAddr(s)
		if parseErr != nil {
			return "", "", fmt.Errorf("%q 不是有效的 IP 地址或 CIDR 网段", input)
		}
		addr = addr.Unmap()
		if addr.Is4() {
			return "ip", addr.String(), nil
		}
		return "ip6", addr.String(), nil
	}

	pfx, parseErr := netip.ParsePrefix(s)
	if parseErr != nil {
		return "", "", fmt.Errorf("%q 不是有效的 IP 地址或 CIDR 网段", input)
	}
	addr := pfx.Addr().Unmap()
	bits := pfx.Bits()
	if pfx.Addr().Is4In6() && bits >= 96 {
		bits -= 96
	}
	pfx = netip.PrefixFrom(addr, bits).Masked()

	if addr.Is4() {
		switch bits {
		case 32:
			return "ip", addr.String(), nil
		case 16, 24:
			return "ip_range", pfx.String(), nil
		default:
			return "", "", fmt.Errorf("Cloudflare IP 访问规则的 IPv4 网段只支持 /16 或 /24（单 IP 可写 /32），%q 不支持", input)
		}
	}

	switch bits {
	case 128:
		return "ip6", addr.String(), nil
	case 32, 48, 64:
		return "ip_range", pfx.String(), nil
	default:
		return "", "", fmt.Errorf("Cloudflare IP 访问规则的 IPv6 网段只支持 /32、/48 或 /64（单 IP 可写 /128），%q 不支持", input)
	}
}

func validateAccessMode(mode string) (string, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	switch m {
	case "block", "managed_challenge", "js_challenge", "challenge", "whitelist":
		return m, nil
	default:
		return "", fmt.Errorf("不支持的 Cloudflare 访问规则动作 %q", mode)
	}
}

// AccessRules lists all IP Access Rules configured on zoneID.
func (c *Client) AccessRules(ctx context.Context, zoneID string) ([]AccessRule, error) {
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/firewall/access_rules/rules"
	var all []AccessRule
	for page := 1; ; page++ {
		q := url.Values{
			"per_page": []string{"100"},
			"page":     []string{strconv.Itoa(page)},
		}
		var batch []AccessRule
		info, err := c.do(ctx, http.MethodGet, path, q, nil, &batch)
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
		} else if len(batch) < 100 {
			break
		}
	}
	return all, nil
}

// CreateAccessRule creates a WAF IP Access Rule on zoneID.
func (c *Client) CreateAccessRule(ctx context.Context, zoneID, mode, target, value, notes string) (AccessRule, error) {
	m, err := validateAccessMode(mode)
	if err != nil {
		return AccessRule{}, err
	}
	body := map[string]any{
		"mode": m,
		"configuration": map[string]string{
			"target": strings.TrimSpace(target),
			"value":  strings.TrimSpace(value),
		},
		"notes": strings.TrimSpace(notes),
	}
	var out AccessRule
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/firewall/access_rules/rules"
	if _, err := c.do(ctx, http.MethodPost, path, nil, body, &out); err != nil {
		return AccessRule{}, err
	}
	return out, nil
}

// CreateIPRule normalizes ipOrCIDR and creates a WAF IP Access Rule on zoneID.
func (c *Client) CreateIPRule(ctx context.Context, zoneID, mode, ipOrCIDR, notes string) (AccessRule, error) {
	target, value, err := TargetForIPOrCIDR(ipOrCIDR)
	if err != nil {
		return AccessRule{}, err
	}
	return c.CreateAccessRule(ctx, zoneID, mode, target, value, notes)
}

// UpdateAccessRule updates an existing WAF IP Access Rule's mode and notes.
func (c *Client) UpdateAccessRule(ctx context.Context, zoneID, ruleID, mode, notes string) (AccessRule, error) {
	m, err := validateAccessMode(mode)
	if err != nil {
		return AccessRule{}, err
	}
	body := map[string]any{
		"mode":  m,
		"notes": strings.TrimSpace(notes),
	}
	var out AccessRule
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/firewall/access_rules/rules/" + url.PathEscape(strings.TrimSpace(ruleID))
	if _, err := c.do(ctx, http.MethodPatch, path, nil, body, &out); err != nil {
		return AccessRule{}, err
	}
	return out, nil
}

// DeleteAccessRule deletes a WAF IP Access Rule by ID.
func (c *Client) DeleteAccessRule(ctx context.Context, zoneID, ruleID string) error {
	path := "/zones/" + url.PathEscape(strings.TrimSpace(zoneID)) + "/firewall/access_rules/rules/" + url.PathEscape(strings.TrimSpace(ruleID))
	_, err := c.do(ctx, http.MethodDelete, path, nil, nil, nil)
	return err
}
