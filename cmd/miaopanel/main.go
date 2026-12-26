// Command miaopanel runs Miao Panel on the local machine: it
// serves the UI on 127.0.0.1 and shows it in its own window (Windows, via
// WebView2) or in the default browser. "miaopanel serve" runs the web
// edition on a server instead (see serve.go).
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"time"
	_ "time/tzdata" // daily reports need the local zone, also in minimal containers

	"github.com/bocmiao/CloudConsoleWithAI/internal/api"
	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/config"
	"github.com/bocmiao/CloudConsoleWithAI/internal/secrets"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
	"github.com/bocmiao/CloudConsoleWithAI/internal/update"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

// preferredPort keeps the address stable between runs when it is free.
const preferredPort = 18765

func main() {
	if len(os.Args) > 1 {
		var err error
		switch os.Args[1] {
		case "serve":
			err = serveMain(os.Args[2:])
		case "mcp":
			err = mcpMain(os.Args[2:])
		case "reset-password":
			err = resetPasswordMain(os.Args[2:])
		case "version":
			fmt.Println(version)
			return
		default:
			goto desktop
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "出错了：", err)
			os.Exit(1)
		}
		return
	}
desktop:
	port := flag.Int("port", preferredPort, "local port for the web UI (falls back to a random free port)")
	dataDir := flag.String("data", "", "data directory (default: the user config dir)")
	noBrowser := flag.Bool("no-browser", false, "in browser mode, do not open the browser automatically")
	browser := flag.Bool("browser", false, "use the browser instead of Miao Panel's own window")
	flag.Parse()
	setupConsole()

	window := hasWindow() && !*browser
	if err := run(*port, *dataDir, !*noBrowser, window); err != nil {
		if window {
			alert("启动失败："+err.Error(), true)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, "启动失败：", err)
		if runtime.GOOS == "windows" {
			fmt.Println("按回车键退出……")
			fmt.Scanln()
		}
		os.Exit(1)
	}
}

func run(port int, dataDir string, openBrowser, window bool) error {
	dir, err := config.DataDir(dataDir)
	if err != nil {
		return err
	}
	first, release := singleInstance()
	if !first {
		return nil
	}
	defer release()
	st, err := store.Open(dir)
	if err != nil {
		return fmt.Errorf("打开数据库: %w", err)
	}
	defer st.Close()
	sec := secrets.Open(dir)

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return err
		}
	}
	boundPort := ln.Addr().(*net.TCPAddr).Port

	tok := make([]byte, 24)
	if _, err := rand.Read(tok); err != nil {
		return err
	}
	token := hex.EncodeToString(tok)
	a := app.New(st, sec)
	a.CacheDir = filepath.Join(dir, "cache")
	a.Version, a.Restart = version, restartSelf
	update.CleanUp()
	warmCtx, stopWarm := context.WithCancel(context.Background())
	defer stopWarm()
	go a.UpdateLoop(warmCtx)
	go a.KeepWarm(warmCtx, 20*time.Minute) // statistics ready before the pages open
	go a.PreloadLoop(warmCtx)              // and what the other pages show
	go a.Monitor(warmCtx)                  // websites every minute, servers every two
	srv := &http.Server{
		Handler:           api.New(a, token, boundPort, version),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	url := api.LaunchURL(boundPort, token)

	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()
	shutdown := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			log.Println(err)
		}
	}

	// Without a window or a console, a message box is what keeps Miao
	// Panel running while it is used in the browser.
	inBrowser := func(note string) {
		_ = openURL(url)
		alert(note+"Miao Panel 正在浏览器中运行：\n"+url+"\n\n点「确定」会退出 Miao Panel。", false)
		shutdown()
	}
	if window {
		err := runWindow(url, dir)
		switch {
		case errors.Is(err, errNoWebView):
			inBrowser("这台电脑缺少 Microsoft Edge WebView2 运行库，所以改用浏览器打开。" +
				"安装 WebView2 之后就能用独立窗口：https://go.microsoft.com/fwlink/p/?LinkId=2124703\n\n")
			return nil
		case err != nil:
			return err
		}
		shutdown()
		return nil
	}
	if !hasConsole() {
		inBrowser("")
		return nil
	}

	fmt.Printf("Miao Panel %s 已启动\n\n", version)
	fmt.Printf("  浏览器地址：%s\n", url)
	fmt.Printf("  数据目录：  %s\n", dir)
	if sec.Kind() == "keychain" {
		fmt.Println("  密钥保存在系统钥匙串（Windows 凭据管理器）中")
	} else {
		fmt.Println("  注意：系统钥匙串不可用，密钥保存在数据目录的 secrets.json 中（仅当前用户可读）")
	}
	fmt.Println("\n关闭这个窗口即可退出 Miao Panel。")

	if openBrowser {
		if err := openURL(url); err != nil {
			fmt.Println("没能自动打开浏览器，请手动复制上面的地址打开。")
		}
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-sig:
		shutdown()
	}
	return nil
}

func openURL(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}
