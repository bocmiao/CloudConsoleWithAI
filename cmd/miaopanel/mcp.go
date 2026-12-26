package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/bocmiao/CloudConsoleWithAI/internal/app"
	"github.com/bocmiao/CloudConsoleWithAI/internal/config"
	"github.com/bocmiao/CloudConsoleWithAI/internal/dbconf"
	"github.com/bocmiao/CloudConsoleWithAI/internal/mcp"
	"github.com/bocmiao/CloudConsoleWithAI/internal/secrets"
	"github.com/bocmiao/CloudConsoleWithAI/internal/store"
)

var errReadOnlySecrets = errors.New("MCP 只读模式禁止修改或删除密钥")

type readOnlySecrets struct {
	primary  secrets.Store
	fallback secrets.Store
}

func openReadOnlySecrets(dir string) secrets.Store {
	fileSec := secrets.OpenFile(dir)
	if _, err := os.Stat(filepath.Join(dir, "secrets.json")); err == nil {
		return readOnlySecrets{primary: fileSec, fallback: secrets.Open(dir)}
	}
	return readOnlySecrets{primary: secrets.Open(dir), fallback: fileSec}
}

func (r readOnlySecrets) Get(key string) (string, error) {
	v, err := r.primary.Get(key)
	if errors.Is(err, secrets.ErrNotFound) && r.fallback != nil {
		return r.fallback.Get(key)
	}
	return v, err
}

func (readOnlySecrets) Set(string, string) error { return errReadOnlySecrets }

func (readOnlySecrets) Delete(string) error { return errReadOnlySecrets }

func (r readOnlySecrets) Kind() string { return r.primary.Kind() }

func mcpMain(args []string) error {
	// Stdout belongs exclusively to MCP JSON-RPC 2.0 frames.
	log.SetOutput(os.Stderr)

	fs := flag.NewFlagSet("mcp", flag.ExitOnError)
	dataDir := fs.String("data", os.Getenv("MIAO_DATA"), "data directory (env MIAO_DATA; default: the user config dir)")
	_ = fs.Parse(args)

	dir, err := config.DataDir(*dataDir)
	if err != nil {
		return err
	}
	sec := openReadOnlySecrets(dir)
	st, err := dbconf.Open(dir, sec)
	if errors.Is(err, dbconf.ErrNotInstalled) {
		st, err = store.Open(dir)
	}
	if err != nil {
		return fmt.Errorf("打开数据库: %w", err)
	}
	defer st.Close()

	a := app.New(st, sec)
	a.CacheDir = filepath.Join(dir, "cache")
	a.DataDir = dir
	a.Version = version

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return mcp.New(a, version).Serve(ctx, os.Stdin, os.Stdout)
}
