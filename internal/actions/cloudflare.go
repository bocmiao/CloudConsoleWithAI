package actions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strconv"
	"strings"

	"github.com/bocmiao/CloudConsoleWithAI/internal/cloudflare"
	"github.com/bocmiao/CloudConsoleWithAI/internal/core"
)

// CFBlockNote marks WAF IP Access Rules managed by Miao Panel on Cloudflare.
const CFBlockNote = "Miao Panel 封禁"

// CFBlockedIPs extracts the IPs and CIDRs blocked or challenged by Miao Panel
// from a zone's Cloudflare IP Access Rules.
func CFBlockedIPs(rules []cloudflare.AccessRule) []string {
	var out []string
	seen := map[string]bool{}
	for _, r := range rules {
		if !strings.HasPrefix(strings.TrimSpace(r.Notes), CFBlockNote) || r.Mode == "whitelist" {
			continue
		}
		v := strings.TrimSpace(r.Configuration.Value)
		if v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

func traceCloudflare(env *Env, run func() Outcome) Outcome {
	var cmds []string
	env.Cloudflare.Trace = func(method, path string, body []byte) {
		line := method + " " + path
		if len(body) > 0 {
			line += " " + string(body)
		}
		cmds = append(cmds, line)
	}
	defer func() { env.Cloudflare.Trace = nil }()
	out := run()
	out.Commands = append([]string{"# 调用 Cloudflare API v4（请求带 Bearer Token，密钥不记录）"}, cmds...)
	return out
}

func applyCloudflare(ctx context.Context, env *Env, r Resolved, progress Progress) Outcome {
	out := &Outcome{Undo: map[string]string{}}
	if env.Cloudflare == nil {
		out.Status = StatusRefused
		out.logf("还没有配置 Cloudflare API Token（设置 → Cloudflare）")
		return *out
	}
	report := func(format string, args ...any) {
		out.logf(format, args...)
		if progress != nil {
			progress(out.Log)
		}
	}
	return traceCloudflare(env, func() Outcome {
		v := r.Values
		switch r.Impl.Cloud {
		case "cf_dns_set":
			return cfApplyDNSSet(ctx, env.Cloudflare, v, out, report)
		case "cf_dns_add":
			return cfApplyDNSAdd(ctx, env.Cloudflare, v, out, report)
		case "cf_dns_modify":
			return cfApplyDNSModify(ctx, env.Cloudflare, v, out, report)
		case "cf_dns_delete":
			return cfApplyDNSDelete(ctx, env.Cloudflare, v, out, report)
		case "cf_dns_proxy":
			return cfApplyDNSProxy(ctx, env.Cloudflare, v, out, report)
		case "cf_ssl_mode":
			return cfApplySSLMode(ctx, env.Cloudflare, v, out, report)
		case "cf_https_always":
			return cfApplyHTTPSAlways(ctx, env.Cloudflare, v, out, report)
		case "cf_cache_purge":
			return cfApplyCachePurge(ctx, env.Cloudflare, v, out, report)
		case "cf_ip_block":
			return cfApplyIPBlock(ctx, env.Cloudflare, v, out, report)
		case "cf_ip_unblock":
			return cfApplyIPUnblock(ctx, env.Cloudflare, v, out, report)
		}
		out.Status = StatusFailed
		out.logf("未知的 Cloudflare 操作 %s", r.Impl.Cloud)
		return *out
	})
}

func undoCloudflare(ctx context.Context, env *Env, r Resolved, undo map[string]string) Outcome {
	out := Outcome{}
	if len(undo) == 0 {
		out.Status = StatusUndone
		out.logf("这一步当时没有做任何修改，不需要撤销")
		return out
	}
	if env.Cloudflare == nil {
		out.Status = StatusRefused
		out.logf("还没有配置 Cloudflare API Token（设置 → Cloudflare）")
		return out
	}
	return traceCloudflare(env, func() Outcome {
		c := env.Cloudflare
		var err error
		switch r.Impl.Cloud {
		case "cf_dns_set", "cf_dns_add", "cf_dns_modify", "cf_dns_delete", "cf_dns_proxy":
			err = cfUndoDNS(ctx, c, r.Impl.Cloud, undo)
		case "cf_ssl_mode":
			err = c.SetSSLMode(ctx, undo["zone_id"], undo["previous_mode"])
		case "cf_https_always":
			err = c.SetAlwaysUseHTTPS(ctx, undo["zone_id"], undo["previous"] == "on")
		case "cf_ip_block", "cf_ip_unblock":
			err = cfUndoIPRule(ctx, c, r.Impl.Cloud, undo)
		default:
			err = fmt.Errorf("未知的 Cloudflare 操作 %s", r.Impl.Cloud)
		}
		if err != nil {
			out.Status = StatusFailed
			out.logf("撤销失败：%v", err)
			return out
		}
		out.Status = StatusUndone
		out.logf("已撤销：恢复了修改前的设置")
		return out
	})
}

func cfFindZone(ctx context.Context, c *cloudflare.Client, domain string) (cloudflare.Zone, error) {
	z, ok, err := c.ZoneByDomain(ctx, domain)
	if err != nil {
		return cloudflare.Zone{}, fmt.Errorf("查询 Cloudflare 站点失败：%w", err)
	}
	if !ok {
		return cloudflare.Zone{}, fmt.Errorf("Cloudflare 账号里没有找到 %s 所在的站点（Zone）", domain)
	}
	return z, nil
}

func cfTargetFQDN(sub, domain string, z cloudflare.Zone) string {
	domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
	if strings.EqualFold(domain, z.Name) {
		return cloudflare.FQDN(sub, z.Name)
	}
	return cloudflare.FQDN(sub, domain)
}

func cfRecordText(r cloudflare.DNSRecord) string {
	cloud := "灰云直连"
	if r.Proxied {
		cloud = "橙云代理"
	}
	if r.Type == "MX" && r.Priority != nil {
		return fmt.Sprintf("MX %d %s", *r.Priority, r.Content)
	}
	if cloudflare.CanProxyType(r.Type) {
		return fmt.Sprintf("%s %s（%s）", r.Type, r.Content, cloud)
	}
	return r.Type + " " + r.Content
}

func cfGone(err error) bool  { return err == nil || cloudflare.IsNotFound(err) }
func cfThere(err error) bool { return err == nil || cloudflare.IsCode(err, 81057) }

func cfPutBack(ctx context.Context, c *cloudflare.Client, zoneID, zoneName string, removed []cloudflare.DNSRecord) error {
	var errs []error
	for _, r := range removed {
		r.ID = ""
		if _, err := c.AddRecord(ctx, zoneID, zoneName, r); !cfThere(err) {
			errs = append(errs, fmt.Errorf("恢复记录 %s %s 失败：%w", r.Name, cfRecordText(r), err))
		}
	}
	return errors.Join(errs...)
}

func cfApplyDNSSet(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	fqdn := cfTargetFQDN(v["subdomain"], v["domain"], z)
	typ := strings.ToUpper(v["type"])
	val := strings.TrimSpace(v["value"])
	if err := CheckRecord(typ, val); err != nil {
		return refuse(out, "%v", err)
	}
	all, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return refuse(out, "读取 %s 的解析记录失败：%v", z.Name, err)
	}
	var old []cloudflare.DNSRecord
	for _, r := range all {
		if strings.EqualFold(r.Name, fqdn) && (r.Type == "A" || r.Type == "AAAA" || r.Type == "CNAME") {
			old = append(old, r)
		}
	}
	wantProxied := false
	switch v["proxied"] {
	case "on":
		wantProxied = true
	case "off":
		wantProxied = false
	default:
		if len(old) == 1 {
			wantProxied = old[0].Proxied
		}
	}
	ttl, _ := strconv.Atoi(v["ttl"])
	wantTTL := cloudflare.AutoTTL
	switch {
	case wantProxied:
		wantTTL = cloudflare.AutoTTL
	case ttl > 0:
		wantTTL = ttl
	case len(old) == 1 && !old[0].Proxied && old[0].TTL > 0:
		wantTTL = old[0].TTL
	}

	if len(old) == 1 && old[0].Type == typ && sameValue(old[0].Content, val) && old[0].Proxied == wantProxied &&
		(wantProxied || v["ttl"] == "" || old[0].TTL == wantTTL) {
		report("%s 已经是 %s，不需要修改", fqdn, cfRecordText(old[0]))
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}

	want := cloudflare.DNSRecord{
		Name:    fqdn,
		Type:    typ,
		Content: val,
		Proxied: wantProxied,
		TTL:     wantTTL,
	}
	out.Undo["zone_id"], out.Undo["zone_name"] = z.ID, z.Name

	if len(old) == 0 {
		report("正在给 %s 添加 %s", fqdn, cfRecordText(want))
		created, err := c.AddRecord(ctx, z.ID, z.Name, want)
		if err != nil {
			return refuse(out, "添加失败：%v", err)
		}
		out.Undo["added"] = created.ID
		out.Result = map[string]string{"record_id": created.ID}
		report("完成：%s 已设置为 %s", fqdn, cfRecordText(created))
		out.Status = StatusDone
		return *out
	}

	// Delete extra conflicting A/AAAA/CNAME records first, then update the last one in place.
	keep := old[len(old)-1]
	var removed []cloudflare.DNSRecord
	for _, r := range old[:len(old)-1] {
		report("正在删除冲突记录 %s %s", r.Name, cfRecordText(r))
		if err := c.DeleteRecord(ctx, z.ID, r.ID); err != nil {
			if backErr := cfPutBack(ctx, c, z.ID, z.Name, removed); backErr != nil {
				out.Status = StatusFailed
				out.logf("删除冲突记录失败：%v；恢复也失败：%v", err, backErr)
				return *out
			}
			out.Status = StatusRolledBack
			out.Undo = map[string]string{}
			out.logf("删除冲突记录失败：%v（已自动恢复已删记录）", err)
			return *out
		}
		removed = append(removed, r)
	}
	want.ID = keep.ID
	want.Comment = keep.Comment
	report("正在把 %s 的 %s 改为 %s", fqdn, cfRecordText(keep), cfRecordText(want))
	updated, err := c.UpdateRecord(ctx, z.ID, z.Name, want)
	if err != nil {
		if len(removed) == 0 {
			return refuse(out, "修改失败：%v", err)
		}
		if backErr := cfPutBack(ctx, c, z.ID, z.Name, removed); backErr != nil {
			out.Status = StatusFailed
			out.logf("修改失败：%v；恢复已删除记录也失败：%v", err, backErr)
			return *out
		}
		out.Status = StatusRolledBack
		out.Undo = map[string]string{}
		out.logf("修改失败：%v（已自动恢复）", err)
		return *out
	}
	if len(removed) > 0 {
		rb, _ := json.Marshal(removed)
		out.Undo["removed"] = string(rb)
	}
	mb, _ := json.Marshal(keep)
	out.Undo["modified"] = string(mb)
	out.Result = map[string]string{"record_id": updated.ID}
	report("完成：%s 已更新为 %s", fqdn, cfRecordText(updated))
	out.Status = StatusDone
	return *out
}

func cfBuildRecord(v map[string]string, fqdn string) cloudflare.DNSRecord {
	typ := strings.ToUpper(v["type"])
	proxied := v["proxied"] == "on" && cloudflare.CanProxyType(typ)
	ttl, _ := strconv.Atoi(v["ttl"])
	if proxied || ttl <= 0 {
		ttl = cloudflare.AutoTTL
	}
	rec := cloudflare.DNSRecord{
		Name:    fqdn,
		Type:    typ,
		Content: strings.TrimSpace(v["value"]),
		Proxied: proxied,
		TTL:     ttl,
		Comment: strings.TrimSpace(v["remark"]),
	}
	if typ == "MX" {
		p, _ := strconv.Atoi(v["mx"])
		if p <= 0 {
			p = 10
		}
		rec.Priority = &p
	}
	return rec
}

func cfApplyDNSAdd(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	fqdn := cfTargetFQDN(v["subdomain"], v["domain"], z)
	want := cfBuildRecord(v, fqdn)
	all, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return refuse(out, "读取 %s 的解析记录失败：%v", z.Name, err)
	}
	for _, r := range all {
		if !strings.EqualFold(r.Name, fqdn) {
			continue
		}
		if r.Type == want.Type && sameValue(r.Content, want.Content) {
			report("%s 已经有 %s，不需要重复添加", fqdn, cfRecordText(r))
			out.Status, out.Undo = StatusDone, map[string]string{}
			return *out
		}
		if want.Type == "CNAME" || r.Type == "CNAME" {
			return refuse(out, "%s 已经有 %s，CNAME 不能与其他同主机记录并存；如需替换请用 cf.dns.record.set 或 cf.dns.record.modify", fqdn, cfRecordText(r))
		}
	}
	report("正在给 %s 添加 %s", fqdn, cfRecordText(want))
	created, err := c.AddRecord(ctx, z.ID, z.Name, want)
	if err != nil {
		return refuse(out, "添加失败：%v", err)
	}
	out.Undo["zone_id"], out.Undo["zone_name"], out.Undo["added"] = z.ID, z.Name, created.ID
	out.Result = map[string]string{"record_id": created.ID}
	report("完成：已添加 %s %s", fqdn, cfRecordText(created))
	out.Status = StatusDone
	return *out
}

func cfFindRecord(ctx context.Context, c *cloudflare.Client, z cloudflare.Zone, id string) (cloudflare.DNSRecord, bool, error) {
	all, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return cloudflare.DNSRecord{}, false, fmt.Errorf("读取 %s 的解析记录失败：%w", z.Name, err)
	}
	for _, r := range all {
		if r.ID == id {
			return r, true, nil
		}
	}
	return cloudflare.DNSRecord{}, false, nil
}

func cfApplyDNSModify(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	old, found, err := cfFindRecord(ctx, c, z, v["record_id"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	if !found {
		return refuse(out, "%s 里找不到编号 %s 的记录，可能已在别处删除", z.Name, v["record_id"])
	}
	fqdn := cfTargetFQDN(v["subdomain"], v["domain"], z)
	want := old
	want.Name = fqdn
	want.Type = strings.ToUpper(v["type"])
	want.Content = strings.TrimSpace(v["value"])
	if !cloudflare.CanProxyType(want.Type) {
		want.Proxied = false
	} else if v["proxied"] != "" {
		want.Proxied = v["proxied"] == "on"
	}
	if want.Proxied {
		want.TTL = cloudflare.AutoTTL
	} else if ttl, err := strconv.Atoi(v["ttl"]); err == nil && ttl > 0 {
		want.TTL = ttl
	}
	if want.Type == "MX" {
		p, _ := strconv.Atoi(v["mx"])
		if p <= 0 && old.Priority != nil && *old.Priority > 0 {
			p = *old.Priority
		}
		if p <= 0 {
			p = 10
		}
		want.Priority = &p
	} else {
		want.Priority = nil
	}
	switch {
	case v["clear_remark"] == "yes":
		want.Comment = ""
	case v["remark"] != "":
		want.Comment = strings.TrimSpace(v["remark"])
	}

	oldPrio, wantPrio := 0, 0
	if old.Priority != nil {
		oldPrio = *old.Priority
	}
	if want.Priority != nil {
		wantPrio = *want.Priority
	}
	if strings.EqualFold(old.Name, want.Name) && old.Type == want.Type && sameValue(old.Content, want.Content) &&
		old.Proxied == want.Proxied && old.TTL == want.TTL && oldPrio == wantPrio && old.Comment == want.Comment {
		report("%s 已经是 %s，不需要修改", old.Name, cfRecordText(old))
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}

	report("正在把 %s 的 %s 改为 %s %s", old.Name, cfRecordText(old), want.Name, cfRecordText(want))
	if _, err := c.UpdateRecord(ctx, z.ID, z.Name, want); err != nil {
		return refuse(out, "修改失败：%v", err)
	}
	b, _ := json.Marshal(old)
	out.Undo["zone_id"], out.Undo["zone_name"], out.Undo["before"] = z.ID, z.Name, string(b)
	report("完成：已更新解析记录")
	out.Status = StatusDone
	return *out
}

func cfApplyDNSDelete(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	old, found, err := cfFindRecord(ctx, c, z, v["record_id"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	if !found {
		report("%s 里已经没有编号 %s 的记录，不需要删除", z.Name, v["record_id"])
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	report("正在删除 %s 的 %s", old.Name, cfRecordText(old))
	if err := c.DeleteRecord(ctx, z.ID, old.ID); err != nil {
		return refuse(out, "删除失败：%v", err)
	}
	b, _ := json.Marshal(old)
	out.Undo["zone_id"], out.Undo["zone_name"], out.Undo["deleted"] = z.ID, z.Name, string(b)
	report("完成：已删除 %s 的 %s", old.Name, cfRecordText(old))
	out.Status = StatusDone
	return *out
}

func cfApplyDNSProxy(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	all, err := c.RecordsForZone(ctx, z.ID, z.Name)
	if err != nil {
		return refuse(out, "读取 %s 的解析记录失败：%v", z.Name, err)
	}
	want := v["proxied"] == "on"
	var targets []cloudflare.DNSRecord
	if id := v["record_id"]; id != "" {
		for _, r := range all {
			if r.ID == id {
				targets = append(targets, r)
				break
			}
		}
		if len(targets) == 0 {
			return refuse(out, "%s 里找不到编号 %s 的记录", z.Name, id)
		}
	} else {
		fqdn := cfTargetFQDN(v["subdomain"], v["domain"], z)
		for _, r := range all {
			if strings.EqualFold(r.Name, fqdn) && cloudflare.CanProxyType(r.Type) {
				targets = append(targets, r)
			}
		}
		if len(targets) == 0 {
			return refuse(out, "%s 下没有可切换 Cloudflare 代理的 A/AAAA/CNAME 记录", fqdn)
		}
	}

	for _, r := range targets {
		if !cloudflare.CanProxyType(r.Type) {
			return refuse(out, "%s 记录不支持开启 Cloudflare 橙云代理，只有 A、AAAA、CNAME 可以", r.Type)
		}
	}

	var changedBefore []cloudflare.DNSRecord
	label := map[bool]string{true: "开启橙云代理", false: "改为灰云直连"}[want]
	for _, r := range targets {
		if r.Proxied == want {
			continue
		}
		report("正在给 %s（%s %s）%s", r.Name, r.Type, r.Content, label)
		if _, err := c.SetRecordProxied(ctx, z.ID, r.ID, want, r.TTL); err != nil {
			for _, prev := range changedBefore {
				_, _ = c.UpdateRecord(ctx, z.ID, z.Name, prev)
			}
			if len(changedBefore) > 0 {
				out.Status = StatusRolledBack
				out.Undo = map[string]string{}
				out.logf("切换失败：%v（已恢复前面修改的记录）", err)
				return *out
			}
			return refuse(out, "切换失败：%v", err)
		}
		changedBefore = append(changedBefore, r)
	}
	if len(changedBefore) == 0 {
		report("所选记录已经是%s状态，不需要修改", map[bool]string{true: "橙云代理", false: "灰云直连"}[want])
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	b, _ := json.Marshal(changedBefore)
	out.Undo["zone_id"], out.Undo["zone_name"], out.Undo["proxy_before"] = z.ID, z.Name, string(b)
	report("完成：已%s（%d 条记录）", label, len(changedBefore))
	out.Status = StatusDone
	return *out
}

func cfUndoDNS(ctx context.Context, c *cloudflare.Client, op string, undo map[string]string) error {
	zoneID, zoneName := undo["zone_id"], undo["zone_name"]
	switch op {
	case "cf_dns_add":
		if err := c.DeleteRecord(ctx, zoneID, undo["added"]); !cfGone(err) {
			return err
		}
		return nil
	case "cf_dns_modify":
		var prev cloudflare.DNSRecord
		if err := json.Unmarshal([]byte(undo["before"]), &prev); err != nil {
			return err
		}
		if _, err := c.UpdateRecord(ctx, zoneID, zoneName, prev); err != nil {
			if cloudflare.IsNotFound(err) {
				prev.ID = ""
				_, err = c.AddRecord(ctx, zoneID, zoneName, prev)
			}
			return err
		}
		return nil
	case "cf_dns_delete":
		var deleted cloudflare.DNSRecord
		if err := json.Unmarshal([]byte(undo["deleted"]), &deleted); err != nil {
			return err
		}
		deleted.ID = ""
		if _, err := c.AddRecord(ctx, zoneID, zoneName, deleted); !cfThere(err) {
			return err
		}
		return nil
	case "cf_dns_proxy":
		var list []cloudflare.DNSRecord
		if err := json.Unmarshal([]byte(undo["proxy_before"]), &list); err != nil {
			return err
		}
		var errs []error
		for _, prev := range list {
			if _, err := c.UpdateRecord(ctx, zoneID, zoneName, prev); err != nil && !cloudflare.IsNotFound(err) {
				errs = append(errs, err)
			}
		}
		return errors.Join(errs...)
	case "cf_dns_set":
		var errs []error
		if undo["added"] != "" {
			if err := c.DeleteRecord(ctx, zoneID, undo["added"]); !cfGone(err) {
				errs = append(errs, err)
			}
		}
		if undo["modified"] != "" {
			var prev cloudflare.DNSRecord
			if err := json.Unmarshal([]byte(undo["modified"]), &prev); err != nil {
				errs = append(errs, err)
			} else if _, err := c.UpdateRecord(ctx, zoneID, zoneName, prev); err != nil {
				if cloudflare.IsNotFound(err) {
					prev.ID = ""
					_, err = c.AddRecord(ctx, zoneID, zoneName, prev)
				}
				if err != nil {
					errs = append(errs, err)
				}
			}
		}
		if undo["removed"] != "" {
			var removed []cloudflare.DNSRecord
			if err := json.Unmarshal([]byte(undo["removed"]), &removed); err != nil {
				errs = append(errs, err)
			} else if err := cfPutBack(ctx, c, zoneID, zoneName, removed); err != nil {
				errs = append(errs, err)
			}
		}
		return errors.Join(errs...)
	}
	return fmt.Errorf("未知的 Cloudflare DNS 操作 %s", op)
}

var cfSSLModeDesc = map[string]string{
	"off":      "关闭加密（仅 HTTP）",
	"flexible": "灵活（Flexible：访客到 Cloudflare 加密，Cloudflare 用明文 HTTP 回源）",
	"full":     "完全（Full：全程 HTTPS 回源，不校验源站证书签发机构）",
	"strict":   "完全（严格 Full Strict：全程 HTTPS 回源并严格校验源站有效证书）",
}

func cfApplySSLMode(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	cur, err := c.ZoneSSLSettings(ctx, z.ID)
	if err != nil {
		return refuse(out, "读取站点 %s 的 SSL/TLS 设置失败：%v", z.Name, err)
	}
	mode := v["mode"]
	if cur.SSL == mode {
		report("站点 %s 的 SSL/TLS 模式已经是 %s（%s），不需要修改", z.Name, mode, cfSSLModeDesc[mode])
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	report("正在把 Cloudflare 站点 %s 的 SSL/TLS 加密模式从 %s 改为 %s（%s）", z.Name, cur.SSL, mode, cfSSLModeDesc[mode])
	if err := c.SetSSLMode(ctx, z.ID, mode); err != nil {
		return refuse(out, "修改 SSL/TLS 模式失败：%v", err)
	}
	out.Undo["zone_id"], out.Undo["previous_mode"] = z.ID, cur.SSL
	report("完成：站点 %s 的 SSL/TLS 模式已设为 %s，全球节点几十秒内生效", z.Name, mode)
	out.Status = StatusDone
	return *out
}

func cfApplyHTTPSAlways(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	cur, err := c.ZoneSSLSettings(ctx, z.ID)
	if err != nil {
		return refuse(out, "读取站点 %s 的 HTTPS 设置失败：%v", z.Name, err)
	}
	want := v["enabled"] == "on"
	verb := map[bool]string{true: "开启", false: "关闭"}[want]
	if cur.AlwaysUseHTTPS == want {
		report("站点 %s 的「始终使用 HTTPS」已经是%s状态，不需要修改", z.Name, verb)
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	report("正在%s Cloudflare 站点 %s 的「始终使用 HTTPS」", verb, z.Name)
	if err := c.SetAlwaysUseHTTPS(ctx, z.ID, want); err != nil {
		return refuse(out, "设置失败：%v", err)
	}
	prev := "off"
	if cur.AlwaysUseHTTPS {
		prev = "on"
	}
	out.Undo["zone_id"], out.Undo["previous"] = z.ID, prev
	report("完成：已%s站点 %s 的「始终使用 HTTPS」", verb, z.Name)
	out.Status = StatusDone
	return *out
}

func cfSplitURLs(s string) ([]string, error) {
	var out []string
	seen := map[string]bool{}
	for _, raw := range strings.FieldsFunc(s, func(r rune) bool { return r == '\n' || r == ',' || r == '，' || r == ' ' || r == '\t' }) {
		raw = strings.TrimSpace(raw)
		if raw == "" || seen[raw] {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("网址 %q 格式不对，请填写以 http:// 或 https:// 开头的完整 URL", raw)
		}
		seen[raw] = true
		out = append(out, raw)
	}
	return out, nil
}

func cfApplyCachePurge(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	if v["type"] == "all" {
		report("正在清理 Cloudflare 站点 %s 的全部边缘缓存（短时间内回源流量会增加）", z.Name)
		if err := c.PurgeAll(ctx, z.ID); err != nil {
			return refuse(out, "清理全站缓存失败：%v", err)
		}
		report("完成：已通知 Cloudflare 清理站点 %s 的全部缓存", z.Name)
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	urls, err := cfSplitURLs(v["targets"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	report("正在刷新 Cloudflare 站点 %s 的 %d 个 URL 缓存", z.Name, len(urls))
	if err := c.PurgeURLs(ctx, z.ID, urls); err != nil {
		return refuse(out, "刷新 URL 缓存失败：%v", err)
	}
	report("完成：已提交 %d 个 URL 的缓存刷新，几十秒内全球生效", len(urls))
	out.Status, out.Undo = StatusDone, map[string]string{}
	return *out
}

func isPrivateIPOrCIDR(input string) bool {
	s := strings.TrimSpace(input)
	if addr, err := netip.ParseAddr(s); err == nil {
		addr = addr.Unmap()
		return addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsUnspecified()
	}
	if pfx, err := netip.ParsePrefix(s); err == nil {
		addr := pfx.Addr().Unmap()
		return addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsUnspecified()
	}
	return false
}

func checkCFIPs(raw string, forbidPrivate bool) error {
	items := splitList(raw)
	if len(items) == 0 {
		return fmt.Errorf("请填写至少一个 IP 或网段")
	}
	for _, item := range items {
		if _, _, err := cloudflare.TargetForIPOrCIDR(item); err != nil {
			return err
		}
		if forbidPrivate && isPrivateIPOrCIDR(item) {
			return fmt.Errorf("%s 是内网或本机保留地址，不能加入公网封禁规则", item)
		}
	}
	return nil
}

func cfApplyIPBlock(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	existing, err := c.AccessRules(ctx, z.ID)
	if err != nil {
		return refuse(out, "读取站点 %s 的访问规则失败：%v", z.Name, err)
	}
	byKey := map[string]cloudflare.AccessRule{}
	for _, r := range existing {
		byKey[r.Configuration.Target+"|"+r.Configuration.Value] = r
	}

	mode := v["mode"]
	if mode == "" {
		mode = "block"
	}
	var createdIDs []string
	var createdKeys []string
	var updatedBefore []cloudflare.AccessRule
	seen := map[string]bool{}

	for _, item := range splitList(v["ips"]) {
		target, val, err := cloudflare.TargetForIPOrCIDR(item)
		if err != nil {
			return refuse(out, "%v", err)
		}
		key := target + "|" + val
		if seen[key] {
			continue
		}
		seen[key] = true

		if cur, ok := byKey[key]; ok {
			if cur.Mode == mode {
				report("%s 已经在站点 %s 的规则里（%s），跳过", val, z.Name, mode)
				continue
			}
			if !strings.HasPrefix(strings.TrimSpace(cur.Notes), CFBlockNote) {
				report("%s 已有手动规则（动作 %s，备注 %q），保持原样不覆盖", val, cur.Mode, cur.Notes)
				continue
			}
			report("正在把 %s 的规则动作从 %s 改为 %s", val, cur.Mode, mode)
			if _, err := c.UpdateAccessRule(ctx, z.ID, cur.ID, mode, cur.Notes); err != nil {
				_ = cfRollbackBlockPartial(ctx, c, z.ID, createdIDs, createdKeys, updatedBefore)
				return refuse(out, "更新规则 %s 失败：%v", val, err)
			}
			updatedBefore = append(updatedBefore, cur)
			continue
		}

		report("正在 Cloudflare 站点 %s 添加规则：%s %s（%s）", z.Name, mode, val, target)
		created, err := c.CreateAccessRule(ctx, z.ID, mode, target, val, CFBlockNote)
		if err != nil {
			_ = cfRollbackBlockPartial(ctx, c, z.ID, createdIDs, createdKeys, updatedBefore)
			return refuse(out, "添加规则 %s 失败：%v", val, err)
		}
		createdIDs = append(createdIDs, created.ID)
		createdKeys = append(createdKeys, key)
	}

	if out.Result == nil {
		out.Result = map[string]string{}
	}
	out.Result["zone"] = z.Name
	if len(createdIDs) == 0 && len(updatedBefore) == 0 {
		report("所有目标 IP 已处于对应防护状态，不需要修改")
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	out.Undo["zone_id"] = z.ID
	if len(createdIDs) > 0 {
		out.Undo["rule_ids"] = strings.Join(createdIDs, ",")
		out.Undo["created_keys"] = strings.Join(createdKeys, ",")
	}
	if len(updatedBefore) > 0 {
		b, _ := json.Marshal(updatedBefore)
		out.Undo["updated"] = string(b)
	}
	report("完成：已在站点 %s 应用 %d 条访问控制规则", z.Name, len(createdIDs)+len(updatedBefore))
	out.Status = StatusDone
	return *out
}

func cfRollbackBlockPartial(ctx context.Context, c *cloudflare.Client, zoneID string, createdIDs, createdKeys []string, updated []cloudflare.AccessRule) error {
	var errs []error
	deletedIDs := map[string]bool{}
	for _, id := range createdIDs {
		if id == "" {
			continue
		}
		if err := c.DeleteAccessRule(ctx, zoneID, id); !cfGone(err) {
			errs = append(errs, err)
		} else {
			deletedIDs[id] = true
		}
	}
	// Also sweep by (target, value) so an intermediate unblock + undo that
	// reassigned a new Cloudflare rule_id is still cleaned up accurately.
	if len(createdKeys) > 0 || len(updated) > 0 {
		wantDelete := map[string]bool{}
		for _, k := range createdKeys {
			if k != "" {
				wantDelete[k] = true
			}
		}
		if rules, err := c.AccessRules(ctx, zoneID); err == nil {
			byKey := map[string]cloudflare.AccessRule{}
			for _, r := range rules {
				k := r.Configuration.Target + "|" + r.Configuration.Value
				byKey[k] = r
				if wantDelete[k] && !deletedIDs[r.ID] && strings.HasPrefix(strings.TrimSpace(r.Notes), CFBlockNote) {
					if err := c.DeleteAccessRule(ctx, zoneID, r.ID); !cfGone(err) {
						errs = append(errs, err)
					}
				}
			}
			for _, prev := range updated {
				targetID := prev.ID
				if cur, ok := byKey[prev.Configuration.Target+"|"+prev.Configuration.Value]; ok {
					targetID = cur.ID
				}
				if _, err := c.UpdateAccessRule(ctx, zoneID, targetID, prev.Mode, prev.Notes); err != nil && !cloudflare.IsNotFound(err) {
					errs = append(errs, err)
				}
			}
			return errors.Join(errs...)
		}
	}
	for _, prev := range updated {
		if _, err := c.UpdateAccessRule(ctx, zoneID, prev.ID, prev.Mode, prev.Notes); err != nil && !cloudflare.IsNotFound(err) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func cfApplyIPUnblock(ctx context.Context, c *cloudflare.Client, v map[string]string, out *Outcome, report func(string, ...any)) Outcome {
	z, err := cfFindZone(ctx, c, v["domain"])
	if err != nil {
		return refuse(out, "%v", err)
	}
	existing, err := c.AccessRules(ctx, z.ID)
	if err != nil {
		return refuse(out, "读取站点 %s 的访问规则失败：%v", z.Name, err)
	}
	byKey := map[string]cloudflare.AccessRule{}
	for _, r := range existing {
		byKey[r.Configuration.Target+"|"+r.Configuration.Value] = r
	}

	var removed []cloudflare.AccessRule
	seen := map[string]bool{}
	for _, item := range splitList(v["ips"]) {
		target, val, err := cloudflare.TargetForIPOrCIDR(item)
		if err != nil {
			return refuse(out, "%v", err)
		}
		key := target + "|" + val
		if seen[key] {
			continue
		}
		seen[key] = true
		cur, ok := byKey[key]
		if !ok {
			continue
		}
		if !strings.HasPrefix(strings.TrimSpace(cur.Notes), CFBlockNote) {
			report("%s 的规则（备注 %q）不是 Miao Panel 创建的，请在 Cloudflare 控制台处理", val, cur.Notes)
			continue
		}
		report("正在站点 %s 解除对 %s 的封禁", z.Name, val)
		if err := c.DeleteAccessRule(ctx, z.ID, cur.ID); err != nil {
			for _, back := range removed {
				_, _ = c.CreateAccessRule(ctx, z.ID, back.Mode, back.Configuration.Target, back.Configuration.Value, back.Notes)
			}
			return refuse(out, "删除规则 %s 失败：%v", val, err)
		}
		removed = append(removed, cur)
	}

	if out.Result == nil {
		out.Result = map[string]string{}
	}
	out.Result["zone"] = z.Name
	if len(removed) == 0 {
		report("站点 %s 中没有这些 IP 的 Miao Panel 封禁规则，不需要修改", z.Name)
		out.Status, out.Undo = StatusDone, map[string]string{}
		return *out
	}
	b, _ := json.Marshal(removed)
	out.Undo["zone_id"], out.Undo["removed"] = z.ID, string(b)
	report("完成：已解除 %d 条封禁规则", len(removed))
	out.Status = StatusDone
	return *out
}

func cfUndoIPRule(ctx context.Context, c *cloudflare.Client, op string, undo map[string]string) error {
	zoneID := undo["zone_id"]
	switch op {
	case "cf_ip_block":
		var ids, keys []string
		if undo["rule_ids"] != "" {
			ids = strings.Split(undo["rule_ids"], ",")
		}
		if undo["created_keys"] != "" {
			keys = strings.Split(undo["created_keys"], ",")
		}
		var updated []cloudflare.AccessRule
		if undo["updated"] != "" {
			if err := json.Unmarshal([]byte(undo["updated"]), &updated); err != nil {
				return err
			}
		}
		return cfRollbackBlockPartial(ctx, c, zoneID, ids, keys, updated)

	case "cf_ip_unblock":
		var removed []cloudflare.AccessRule
		if err := json.Unmarshal([]byte(undo["removed"]), &removed); err != nil {
			return err
		}
		var errs []error
		for _, r := range removed {
			if _, err := c.CreateAccessRule(ctx, zoneID, r.Mode, r.Configuration.Target, r.Configuration.Value, r.Notes); err != nil && !cloudflare.IsCode(err, 10009) {
				errs = append(errs, err)
			}
		}
		return errors.Join(errs...)
	}
	return fmt.Errorf("未知的 Cloudflare 防护回滚操作 %s", op)
}

func cfCheckTTL(raw string) error {
	if raw == "" {
		return nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || (n > 1 && n < 60) || n > 86400 {
		return fmt.Errorf("Cloudflare 的 TTL 只能填 1（自动）或 60~86400 秒")
	}
	return nil
}

func cfCheckRecordParams(v map[string]string) error {
	if err := CheckRecord(v["type"], v["value"]); err != nil {
		return err
	}
	if v["proxied"] == "on" && !cloudflare.CanProxyType(v["type"]) {
		return fmt.Errorf("%s 记录不能开启 Cloudflare 代理（橙云），只有 A、AAAA、CNAME 可以", v["type"])
	}
	return cfCheckTTL(v["ttl"])
}

func init() {
	domain := Param{Name: "domain", Kind: "host", Required: true, Desc: "Cloudflare 站点域名，例如 example.com"}
	recordID := Param{Name: "record_id", Kind: "name", Required: true, Desc: "记录编号（cloudflare_dns 返回的 id）"}
	impl := func(op, downtime, undo string) map[string]Impl {
		return map[string]Impl{"*": {Via: "Cloudflare 接口", Cloud: op, Downtime: downtime, Undo: undo}}
	}

	register(&Capability{
		Name: "cf.dns.record.set", Title: "设置 Cloudflare DNS 解析", Risk: core.R2, Reversible: true,
		Params: []Param{
			domain,
			{Name: "subdomain", Kind: "subdomain", Required: true, Desc: "主机记录，例如 www、blog；主域名本身填 @"},
			{Name: "type", Kind: "enum", Enum: []string{"A", "AAAA", "CNAME"}, Required: true, Desc: "A 指向 IPv4，AAAA 指向 IPv6，CNAME 指向域名"},
			{Name: "value", Kind: "text", Required: true, Desc: "目标 IP 地址或域名"},
			{Name: "proxied", Kind: "enum", Enum: []string{"on", "off"}, Desc: "on 开启橙云代理（隐藏源站 IP、启用 CDN/WAF，TTL 自动为 1）；off 灰云仅做 DNS 解析"},
			{Name: "ttl", Kind: "int", Min: 1, Max: 86400, Desc: "TTL（秒）：1 表示自动（开启代理时固定为 1），手动指定为 60~86400"},
		},
		Impls: impl("cf_dns_set", "开启代理时几十秒生效，灰云按 TTL 生效；原地替换同主机名的 A/AAAA/CNAME 记录", "恢复这个主机记录修改前的解析与代理状态"),
		Check: func(v map[string]string) error {
			if err := CheckRecord(v["type"], v["value"]); err != nil {
				return err
			}
			return cfCheckTTL(v["ttl"])
		},
	})

	cfFields := func(add bool) []Param {
		ps := []Param{
			{Name: "subdomain", Kind: "subdomain", Required: true, Desc: "主机记录，例如 www、blog；主域名本身填 @，泛解析填 *"},
			{Name: "type", Kind: "enum", Enum: RecordTypes, Required: true, Desc: "记录类型"},
			{Name: "value", Kind: "text", Required: true, Desc: recordValueDesc},
			{Name: "proxied", Kind: "enum", Enum: []string{"on", "off"}, Desc: "on 开启橙云代理（仅 A/AAAA/CNAME 支持），off 灰云仅解析"},
			{Name: "ttl", Kind: "int", Min: 1, Max: 86400, Desc: "TTL（秒）：1 表示自动，手动指定为 60~86400"},
			{Name: "mx", Kind: "int", Min: 1, Max: 65535, Desc: "MX 优先级（MX 记录用）"},
			{Name: "remark", Kind: "text", Desc: "记录备注（comment）"},
		}
		if add {
			ps[3].Default = "off"
			ps[4].Default = "1"
		} else {
			ps = append(ps, Param{Name: "clear_remark", Kind: "enum", Enum: []string{"yes"}, Desc: "yes 清空备注"})
		}
		return ps
	}

	register(&Capability{
		Name: "cf.dns.record.add", Title: "添加 Cloudflare 解析记录", Risk: core.R2, Reversible: true,
		Params: append([]Param{domain}, cfFields(true)...),
		Impls:  impl("cf_dns_add", "几十秒到几分钟内生效", "删除新增的解析记录"),
		Check:  cfCheckRecordParams,
	})

	register(&Capability{
		Name: "cf.dns.record.modify", Title: "修改 Cloudflare 解析记录", Risk: core.R2, Reversible: true,
		Params: append([]Param{domain, recordID}, cfFields(false)...),
		Impls:  impl("cf_dns_modify", "几十秒到几分钟内生效", "把这条记录恢复为修改前的内容与代理状态"),
		Check:  cfCheckRecordParams,
	})

	register(&Capability{
		Name: "cf.dns.record.delete", Title: "删除 Cloudflare 解析记录", Risk: core.R2, Reversible: true,
		Params: []Param{domain, recordID},
		Impls:  impl("cf_dns_delete", "删除后该解析失效", "按原来的内容和代理状态重新添加这条记录"),
	})

	register(&Capability{
		Name: "cf.dns.proxy.set", Title: "切换 Cloudflare 橙云/灰云代理", Risk: core.R2, Reversible: true,
		Params: []Param{
			domain,
			{Name: "record_id", Kind: "name", Desc: "记录编号（cloudflare_dns 返回的 id）；不填时按 subdomain 匹配"},
			{Name: "subdomain", Kind: "subdomain", Desc: "主机记录，例如 www、blog、@；未填 record_id 时必填"},
			{Name: "proxied", Kind: "enum", Enum: []string{"on", "off"}, Required: true, Desc: "on 开启橙云代理（隐藏源站 IP），off 改为灰云直连"},
		},
		Impls: impl("cf_dns_proxy", "切换代理状态几十秒内生效；开启橙云前请确认源站 SSL 模式匹配，避免重定向循环或 525/526 错误", "恢复原来的橙云/灰云状态与 TTL"),
		Check: func(v map[string]string) error {
			if v["record_id"] == "" && v["subdomain"] == "" {
				return fmt.Errorf("请填写 record_id 或 subdomain")
			}
			return nil
		},
	})

	register(&Capability{
		Name: "cf.ssl.mode.set", Title: "设置 Cloudflare SSL/TLS 加密模式", Risk: core.R2, Reversible: true,
		Params: []Param{
			domain,
			{Name: "mode", Kind: "enum", Enum: []string{"off", "flexible", "full", "strict"}, Required: true,
				Desc: "strict 完全（严格，推荐：源站有有效证书）；full 完全（源站有自签证书）；flexible 灵活（明文 HTTP 回源，源站开启强制 HTTPS 时会导致无限重定向！）；off 关闭 HTTPS"},
		},
		Impls: impl("cf_ssl_mode", "全球节点几十秒内生效；源站有有效证书时推荐 strict", "恢复原来的 SSL/TLS 加密模式"),
		RiskFor: func(v map[string]string) core.Risk {
			if v["mode"] == "off" {
				return core.R3
			}
			return core.R2
		},
	})

	register(&Capability{
		Name: "cf.https.always.set", Title: "设置 Cloudflare 始终使用 HTTPS", Risk: core.R2, Reversible: true,
		Params: []Param{
			domain,
			{Name: "enabled", Kind: "enum", Enum: []string{"on", "off"}, Required: true, Desc: "on 开启（自动将 http:// 301 跳转到 https://），off 关闭"},
		},
		Impls: impl("cf_https_always", "不影响正常 HTTPS 访问，全球节点几十秒内生效", "恢复原来的「始终使用 HTTPS」开关状态"),
	})

	register(&Capability{
		Name: "cf.cache.purge", Title: "清理 Cloudflare 边缘缓存", Risk: core.R2,
		NoUndo: "清除缓存只是让 Cloudflare 节点重新从源站拉取最新内容，不需要也无法回滚",
		Params: []Param{
			domain,
			{Name: "type", Kind: "enum", Enum: []string{"url", "all"}, Default: "url",
				Desc: "url：刷新指定网址（推荐，超过 30 条自动分批）；all：清理整个站点全部缓存（短时间内源站回源压力会上升）"},
			{Name: "targets", Kind: "lines", Desc: "type=url 时必填：完整网址（https:// 开头），多个用换行或逗号分隔；type=all 时不填"},
		},
		Impls: impl("cf_cache_purge", "不中断访问，缓存清理后首次访问会回源拉取", ""),
		Check: func(v map[string]string) error {
			if v["type"] == "all" {
				if strings.TrimSpace(v["targets"]) != "" {
					return fmt.Errorf("type=all 时不需要填 targets")
				}
				return nil
			}
			urls, err := cfSplitURLs(v["targets"])
			if err != nil {
				return err
			}
			if len(urls) == 0 {
				return fmt.Errorf("type=url 时请填写要刷新的完整网址（https:// 开头）")
			}
			return nil
		},
	})

	register(&Capability{
		Name: "cf.ip.block", Title: "Cloudflare 封禁或挑战 IP", Risk: core.R2, Reversible: true,
		Params: []Param{
			domain,
			{Name: "ips", Kind: "iplist", Required: true, Desc: "要处理的 IP 或网段（IPv4 支持单 IP、/32、/24、/16；IPv6 支持单 IP、/128、/64、/48、/32），多个用逗号分隔"},
			{Name: "mode", Kind: "enum", Enum: []string{"block", "managed_challenge", "js_challenge"}, Default: "block",
				Desc: "block 直接拦截、managed_challenge 托管挑战（推荐防刷）、js_challenge JavaScript 挑战"},
		},
		Impls: impl("cf_ip_block", "被命中 IP 的访问会在 Cloudflare 边缘被拦截或质询，几十秒内生效", "删除本次新增的访问控制规则并恢复改动过的规则"),
		Check: func(v map[string]string) error { return checkCFIPs(v["ips"], true) },
	})

	register(&Capability{
		Name: "cf.ip.unblock", Title: "Cloudflare 解除 IP 封禁", Risk: core.R1, Reversible: true,
		Params: []Param{
			domain,
			{Name: "ips", Kind: "iplist", Required: true, Desc: "要解除封禁的 IP 或网段，多个用逗号分隔（仅解除 Miao Panel 创建的规则）"},
		},
		Impls: impl("cf_ip_unblock", "这些 IP 可以重新正常访问", "按原动作重新加上封禁或挑战规则"),
		Check: func(v map[string]string) error { return checkCFIPs(v["ips"], false) },
	})
}
