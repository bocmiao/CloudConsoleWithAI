// Package app is Miao Panel's application layer: it ties the store,
// secrets, SSH and AI packages together behind operations the HTTP API
// exposes.
package app

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"

	"github.com/bocmiao/CloudConsoleWithAI/internal/actions"
	"github.com/bocmiao/CloudConsoleWithAI/internal/profile"
	"github.com/bocmiao/CloudConsoleWithAI/internal/secrets"
	"github.com/bocmiao/CloudConsoleWithAI/internal/sshx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
	"github.com/bocmiao/CloudConsoleWithAI/internal/tatx"
	"github.com/bocmiao/CloudConsoleWithAI/internal/update"
	"github.com/bocmiao/CloudConsoleWithAI/scripts"
)

// App holds the long-lived state of one running Miao Panel.
type App struct {
	Store   *store.Store
	Secrets secrets.Store
	// Dial opens SSH connections; tests replace it.
	Dial func(ctx context.Context, t sshx.Target) (*sshx.Client, error)
	// TencentEndpoint overrides Tencent Cloud API addresses; tests set it.
	TencentEndpoint func(service string) string
	// Version is the running Miao Panel's version.
	Version string
	// Restart starts the program again (after an update); nil where it
	// cannot restart itself.
	Restart func(exe string) error
	// Updater finds and fetches new releases; tests point it elsewhere.
	Updater *update.Checker
	// UpdateExe is the program file an update replaces; tests set it.
	UpdateExe string
	// DataDir is the web edition's data directory: an update goes there
	// (update.LocalPath) when the program cannot replace itself.
	DataDir string
	// AliyunCloudEndpoint overrides 阿里云 API addresses for servers, DNS
	// and CDN; tests set it.
	AliyunCloudEndpoint func(product, region string) string
	// AliyunEndpoint, when set, sends Alibaba Cloud SMS there (tests).
	AliyunEndpoint string
	// CloudflareEndpoint, when set, overrides Cloudflare API v4 base URL (tests).
	CloudflareEndpoint string
	// PollInterval, when set, is how often running actions check on
	// progress; tests shorten it.
	PollInterval time.Duration
	// Analyst, when set, stands in for the model that reads suspicious IPs
	// on the statistics page; tests set it.
	Analyst func(ctx context.Context, prompt string) (string, error)
	// ProbeTransport, when set, answers the monitoring's website checks
	// (tests and demos).
	ProbeTransport http.RoundTripper
	// CacheDir keeps downloaded files such as EdgeOne's offline logs.
	CacheDir string
	// Reviewer, when set, stands in for the model that independently
	// reviews AI-written commands; tests set it.
	Reviewer func(ctx context.Context, prompt string) (string, error)

	mu        sync.Mutex
	convs     map[string]*conversation
	stops     map[string]context.CancelFunc // answers being given, by conversation
	locks     serverLocks
	cloud     cloudCache
	aliCloud  aliCache
	upd       updateState
	certs     certCache
	visits    snapshots[VisitsView]
	pages     pageCache // page data kept ready (pages.go)
	ipf       ipFacts
	terms     terminals
	fpool     filePool
	ppool     panelPool
	smsCount  smsCounter
	eoReports eoReportCache
	lines     dnsLines
	mon       monitorState
}

// New creates an App.
func New(st *store.Store, sec secrets.Store) *App {
	a := &App{Store: st, Secrets: sec, Dial: sshx.Dial, convs: map[string]*conversation{}, stops: map[string]context.CancelFunc{}}
	a.recoverInterrupted()
	return a
}

// UserError is an error whose message is meant for the user as-is.
type UserError struct {
	Msg string
	// Code lets the page react to some errors, e.g. "conflict" when a
	// file changed or a name is taken, so it can offer to overwrite.
	Code string `json:"code,omitempty"`
}

func (e *UserError) Error() string { return e.Msg }

func userErr(format string, args ...any) error { return &UserError{Msg: fmt.Sprintf(format, args...)} }

// friendlySSHError explains common connection failures in plain words.
func friendlySSHError(err error) error {
	var ue *UserError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &ue):
		return err
	case errors.Is(err, sshx.ErrHostKeyChanged):
		return userErr("服务器的身份指纹和第一次连接时不一样。可能是服务器重装过系统，也可能有人在冒充这台服务器。为了安全已停止连接。如果你确认是重装导致的，请删除这台服务器后重新添加。")
	case strings.Contains(err.Error(), "unable to authenticate"):
		return userErr("登录失败：用户名、密码或密钥不正确。")
	case strings.Contains(err.Error(), "parse key file"), strings.Contains(err.Error(), "read key file"):
		return userErr("密钥文件读取失败：%v", err)
	}
	var netErr net.Error
	if errors.As(err, &netErr) || strings.Contains(err.Error(), "connection refused") ||
		strings.Contains(err.Error(), "no such host") {
		return userErr("连不上服务器：请检查 IP 和端口是否正确，以及云服务器的防火墙（安全组）是否放行了 SSH 端口。（%v）", err)
	}
	return err
}

// AddServerRequest is what the user fills in to add a server.
type AddServerRequest struct {
	Name          string `json:"name"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	AuthKind      string `json:"authKind"` // password | key | tat
	Password      string `json:"password"`
	KeyPath       string `json:"keyPath"`
	KeyText       string `json:"keyText"` // the private key pasted in, instead of a file
	KeyPassphrase string `json:"keyPassphrase"`
	// For tat: the Tencent Cloud instance, reached through its automation
	// agent instead of SSH.
	InstanceID string `json:"instanceId"`
	Region     string `json:"region"`
}

var (
	instanceRe = regexp.MustCompile(`^(lhins|ins)-[a-z0-9]{6,20}$`)
	regionRe   = regexp.MustCompile(`^[a-z]{2,3}(-[a-z0-9]+){1,3}$`)
)

var hostRe = regexp.MustCompile(`^[A-Za-z0-9.:\-\[\]]+$`)

// checkKey says early, in words, when a pasted private key cannot be used.
func checkKey(text, passphrase string) error {
	var err error
	if passphrase != "" {
		_, err = ssh.ParsePrivateKeyWithPassphrase([]byte(text+"\n"), []byte(passphrase))
	} else {
		_, err = ssh.ParsePrivateKey([]byte(text + "\n"))
	}
	var missing *ssh.PassphraseMissingError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &missing):
		return userErr("这个私钥有密码保护，请填写密钥密码")
	case errors.Is(err, x509.IncorrectPasswordError), strings.Contains(err.Error(), "decryption password incorrect"):
		return userErr("密钥密码不对")
	}
	return userErr("私钥格式不对：请粘贴完整的私钥，包括 -----BEGIN … PRIVATE KEY----- 和 -----END … PRIVATE KEY----- 两行（不是 .pub 公钥）")
}

func secretKey(id int64, what string) string {
	return "server/" + strconv.FormatInt(id, 10) + "/" + what
}

// AddServer validates and saves a server. Credentials go to the secret store.
func (a *App) AddServer(req AddServerRequest) (store.Server, error) {
	req.Host = strings.TrimSpace(req.Host)
	req.Name = strings.TrimSpace(req.Name)
	req.Username = strings.TrimSpace(req.Username)
	if req.Host == "" || len(req.Host) > 253 || !hostRe.MatchString(req.Host) {
		return store.Server{}, userErr("请填写正确的服务器 IP 或域名")
	}
	if utf8.RuneCountInString(req.Name) > 100 || len(req.Username) > 64 || len(req.KeyPath) > 1024 {
		return store.Server{}, userErr("名称最多 100 个字，用户名最多 64 个字符，密钥文件路径最多 1024 个字符")
	}
	if req.Port == 0 {
		req.Port = 22
	}
	if req.Port < 1 || req.Port > 65535 {
		return store.Server{}, userErr("端口必须在 1 到 65535 之间")
	}
	if req.Username == "" || req.AuthKind == "tat" {
		req.Username = "root" // the automation agent runs commands as root
	}
	if req.Name == "" {
		req.Name = req.Host
	}
	switch req.AuthKind {
	case "password":
		if req.Password == "" {
			return store.Server{}, userErr("请填写登录密码")
		}
	case "key":
		req.KeyText = strings.TrimSpace(req.KeyText)
		switch {
		case req.KeyText != "":
			req.KeyPath = ""
			if err := checkKey(req.KeyText, req.KeyPassphrase); err != nil {
				return store.Server{}, err
			}
		case strings.TrimSpace(req.KeyPath) == "":
			return store.Server{}, userErr("请粘贴私钥，或者填写密钥文件的位置")
		}
	case "tat":
		if !instanceRe.MatchString(req.InstanceID) || !regionRe.MatchString(req.Region) {
			return store.Server{}, userErr("请从腾讯云里选择这台服务器（需要实例 ID 和地域）")
		}
		if a.tencentClient() == nil {
			return store.Server{}, userErr("用自动化助手连接要先在「设置 → 腾讯云」填写密钥")
		}
	default:
		return store.Server{}, userErr("请选择登录方式")
	}
	sv, err := a.Store.AddServer(store.Server{
		Name: req.Name, Host: req.Host, Port: req.Port, Username: req.Username,
		AuthKind: req.AuthKind, KeyPath: strings.TrimSpace(req.KeyPath), InstanceID: req.InstanceID, Region: req.Region,
	})
	if err != nil {
		return sv, err
	}
	var secErr error
	if req.AuthKind == "password" {
		secErr = a.Secrets.Set(secretKey(sv.ID, "password"), req.Password)
	} else {
		if req.KeyText != "" {
			secErr = a.Secrets.Set(secretKey(sv.ID, "key"), req.KeyText+"\n")
		}
		if secErr == nil && req.KeyPassphrase != "" {
			secErr = a.Secrets.Set(secretKey(sv.ID, "passphrase"), req.KeyPassphrase)
		}
	}
	if secErr != nil {
		_ = a.Store.DeleteServer(sv.ID)
		return store.Server{}, fmt.Errorf("save credentials: %w", secErr)
	}
	_ = a.Store.Audit("user", "server.add", sv.Name, fmt.Sprintf("%s@%s:%d", sv.Username, sv.Host, sv.Port))
	return sv, nil
}

// DeleteServer removes a server and its stored credentials.
func (a *App) DeleteServer(id int64) error {
	sv, err := a.Store.GetServer(id)
	if err != nil {
		return err
	}
	_ = a.Secrets.Delete(secretKey(id, "password"))
	_ = a.Secrets.Delete(secretKey(id, "passphrase"))
	_ = a.Secrets.Delete(secretKey(id, "key"))
	_ = a.Secrets.Delete(secretKey(id, "1panel_key"))
	_ = a.Store.DeleteSetting(onePanelKey(id))
	if err := a.Store.DeleteServer(id); err != nil {
		return err
	}
	a.forgetServer(id)
	a.relistTargets()
	_ = a.Store.Audit("user", "server.delete", sv.Name, sv.Host)
	return nil
}

func (a *App) target(sv store.Server) (sshx.Target, error) {
	t := sshx.Target{Host: sv.Host, Port: sv.Port, User: sv.Username, KnownHostKey: sv.HostKey}
	if sv.AuthKind == "key" {
		t.KeyPath = sv.KeyPath
		if k, err := a.Secrets.Get(secretKey(sv.ID, "key")); err == nil && k != "" {
			t.KeyPEM = []byte(k)
		} else if sv.KeyPath == "" {
			return t, userErr("找不到这台服务器保存的私钥，请删除后重新添加")
		}
		if p, err := a.Secrets.Get(secretKey(sv.ID, "passphrase")); err == nil {
			t.KeyPassphrase = p
		}
		return t, nil
	}
	p, err := a.Secrets.Get(secretKey(sv.ID, "password"))
	if err != nil {
		return t, userErr("找不到这台服务器保存的密码，请删除后重新添加")
	}
	t.Password = p
	return t, nil
}

// connect opens a way into a server: SSH, pinning its host key on first
// use, or Tencent Cloud's automation agent.
func (a *App) connect(ctx context.Context, id int64) (store.Server, sshx.Conn, error) {
	sv, err := a.Store.GetServer(id)
	if err != nil {
		return sv, nil, userErr("找不到这台服务器（编号 %d）", id)
	}
	if sv.AuthKind == "tat" {
		c, err := a.tatConn(sv)
		return sv, c, err
	}
	t, err := a.target(sv)
	if err != nil {
		return sv, nil, err
	}
	c, err := a.Dial(ctx, t)
	if err != nil {
		return sv, nil, friendlySSHError(err)
	}
	if sv.HostKey == "" && c.HostKey != "" {
		if err := a.Store.SetHostKey(sv.ID, c.HostKey); err != nil {
			c.Close()
			return sv, nil, err
		}
		sv.HostKey = c.HostKey
		_ = a.Store.Audit("system", "server.hostkey.recorded", sv.Name, c.HostKey)
	}
	return sv, c, nil
}

// tatConn reaches a server through Tencent Cloud's automation agent.
func (a *App) tatConn(sv store.Server) (*tatx.Conn, error) {
	cloud := a.tencentClient()
	if cloud == nil {
		return nil, userErr("这台服务器通过腾讯云自动化助手连接，请先在「设置 → 腾讯云」填写密钥")
	}
	poll := time.Second
	if a.PollInterval > 0 {
		poll = a.PollInterval
	}
	return &tatx.Conn{Cloud: cloud, Region: sv.Region, Instance: sv.InstanceID, Poll: poll}, nil
}

// viaOf says how commands reach a server, for the execution log.
func viaOf(sv store.Server) string {
	if sv.AuthKind == "tat" {
		return "腾讯云自动化助手"
	}
	return "SSH 命令"
}

// TestResult is shown after "测试连接".
type TestResult struct {
	HostKey string `json:"hostKey"`
	Output  string `json:"output"`
}

// TestConnection logs in and runs a harmless command.
func (a *App) TestConnection(ctx context.Context, id int64) (TestResult, error) {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	sv, c, err := a.connect(ctx, id)
	if err != nil {
		return TestResult{}, err
	}
	defer c.Close()
	e := a.startExec(store.ExecLog{ServerID: sv.ID, ServerName: sv.Name, Adapter: sv.Adapter, Origin: originOf(ctx),
		Kind: store.ExecRead, Title: "测试连接", Via: viaOf(sv)})
	res, err := c.Run(ctx, "uname -srm; id -un", "", 4096)
	e.Commands = res.Command
	if err != nil {
		a.finishExec(&e, actions.StatusFailed, err.Error())
		return TestResult{}, friendlySSHError(err)
	}
	a.finishExec(&e, actions.StatusDone, res.Stdout+res.Stderr)
	_ = a.Store.Audit("user", "server.test", sv.Name, "ok")
	return TestResult{HostKey: sv.HostKey, Output: strings.TrimSpace(res.Stdout)}, nil
}

const maxDiscoverOutput = 256 << 10

// Discover runs discover.sh. With no sections it runs everything and saves
// the result as the server's profile; with sections it only returns them.
func (a *App) Discover(ctx context.Context, id int64, sections []string) (string, *profile.Profile, error) {
	defer a.relistTargets() // what the server runs may have changed
	for _, s := range sections {
		if !scripts.ValidSection(s) {
			return "", nil, userErr("未知的检查项：%s", s)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	sv, c, err := a.connect(ctx, id)
	if err != nil {
		return "", nil, err
	}
	defer c.Close()
	title := "识别服务器环境"
	if len(sections) > 0 {
		title = "只读检查：" + strings.Join(sections, "、")
	}
	res, err := a.runDiscover(ctx, sv, c, sections, title)
	if err != nil {
		return "", nil, friendlySSHError(err)
	}
	if strings.TrimSpace(res.Stdout) == "" {
		return "", nil, userErr("识别脚本没有输出（退出码 %d）：%s", res.ExitCode, strings.TrimSpace(res.Stderr))
	}
	raw := res.Stdout
	if res.Truncated {
		raw += "\n（输出过长，已截断）\n"
	}
	prof := profile.Parse(raw)
	if len(sections) == 0 {
		if err := a.Store.SaveProfile(sv.ID, raw, prof.Adapter); err != nil {
			return raw, prof, err
		}
		_ = a.Store.Audit("user", "server.discover", sv.Name,
			fmt.Sprintf("适配器 %s，发现 %d 项", prof.Adapter, len(prof.Findings)))
	}
	return raw, prof, nil
}

// runDiscover runs the read-only discover.sh and logs it.
func (a *App) runDiscover(ctx context.Context, sv store.Server, c sshx.Conn, sections []string, title string) (sshx.Result, error) {
	e := a.startExec(store.ExecLog{ServerID: sv.ID, ServerName: sv.Name, Adapter: sv.Adapter, Origin: originOf(ctx),
		Kind: store.ExecRead, Title: title, Via: "只读脚本", ScriptName: "discover.sh"})
	res, err := c.RunScript(ctx, sv.Username, scripts.Discover, sections, maxDiscoverOutput)
	e.Commands = "# 把只读识别脚本 discover.sh 通过标准输入交给服务器执行（全文见「脚本」）\n" + res.Command
	switch {
	case err != nil:
		a.finishExec(&e, actions.StatusFailed, err.Error())
	case strings.TrimSpace(res.Stdout) == "":
		a.finishExec(&e, actions.StatusFailed, fmt.Sprintf("没有输出（退出码 %d）：%s", res.ExitCode, res.Stderr))
	default:
		a.finishExec(&e, actions.StatusDone, res.Stdout)
	}
	return res, err
}

// ProfileView is a server with its latest parsed profile.
type ProfileView struct {
	Server      store.Server     `json:"server"`
	Profile     *profile.Profile `json:"profile"`
	CollectedAt string           `json:"collectedAt"`
	Raw         string           `json:"raw"`
}

// Profile returns the stored profile; Profile is nil if discovery never ran.
func (a *App) Profile(id int64) (ProfileView, error) {
	sv, err := a.Store.GetServer(id)
	if err != nil {
		return ProfileView{}, userErr("找不到这台服务器（编号 %d）", id)
	}
	v := ProfileView{Server: sv}
	raw, at, err := a.Store.GetProfile(id)
	if errors.Is(err, store.ErrNotFound) {
		return v, nil
	}
	if err != nil {
		return v, err
	}
	v.Profile, v.CollectedAt, v.Raw = profile.Parse(raw), at, raw
	return v, nil
}
