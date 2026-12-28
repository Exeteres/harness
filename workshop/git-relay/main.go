package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sync/atomic"
	"time"
)

const owner = "highstate-io"

type grant struct {
	Token, JIT string
	Expires    int64
}
type credentials struct{ value atomic.Pointer[grant] }

func (c *credentials) token(context.Context) (string, error) {
	g := c.value.Load()
	if g == nil || g.Expires <= time.Now().Unix() {
		return "", errors.New("expired grant")
	}
	return g.Token, nil
}

func (c *credentials) receive(l net.Listener) (string, error) {
	conn, err := l.Accept()
	if err != nil {
		return "", err
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	var g grant
	if json.NewDecoder(io.LimitReader(conn, 1<<20)).Decode(&g) != nil || g.Token == "" || g.Expires <= time.Now().Unix() {
		return "", errors.New("invalid grant")
	}
	jit := g.JIT
	g.JIT = ""
	c.value.Store(&g)
	return jit, os.Chtimes("refresh", time.Now(), time.Unix(g.Expires, 0))
}

func runnerEnv(addr string) []string {
	base := "http://" + addr + "/"
	env := []string{"GIT_CONFIG_COUNT=4", "CARGO_NET_GIT_FETCH_WITH_CLI=true", "GIT_TERMINAL_PROMPT=0"}
	for i, prefix := range []string{"https://github.com/", "ssh://git@github.com/", "git@github.com:"} {
		env = append(env, fmt.Sprintf("GIT_CONFIG_KEY_%d=url.%s%s/.insteadOf", i, base, owner), fmt.Sprintf("GIT_CONFIG_VALUE_%d=%s%s/", i, prefix, owner))
	}
	return append(env, "GIT_CONFIG_KEY_3=http."+base+".postBuffer", fmt.Sprintf("GIT_CONFIG_VALUE_3=%d", maxPost))
}

func runner() error {
	dir, err := os.Getwd()
	if err != nil {
		return err
	}
	refresh, err := net.Listen("unix", "refresh")
	if err != nil {
		return err
	}
	defer refresh.Close()
	jit, err := net.ListenUnix("unix", &net.UnixAddr{Name: "jit", Net: "unix"})
	if err != nil {
		return err
	}
	defer jit.Close()
	if notify, err := net.Dial("unixgram", dir+".notify"); err == nil {
		notify.Write([]byte{1})
		notify.Close()
	}
	jit.SetDeadline(time.Now().Add(180 * time.Second))
	var creds credentials
	config, err := creds.receive(jit)
	jit.Close()
	if err != nil || !regexp.MustCompile(`^[A-Za-z0-9+/=]+$`).MatchString(config) {
		return errors.New("invalid JIT")
	}
	go func() {
		for {
			if _, err := creds.receive(refresh); errors.Is(err, net.ErrClosed) {
				return
			}
		}
	}()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	proxy := relay{owner: owner, allowPush: true, token: creds.token, transport: http.DefaultTransport}
	go proxy.server().Serve(listener)
	cmd := exec.Command("bin/Runner.Listener", "run")
	cmd.Env = append(os.Environ(), runnerEnv(listener.Addr().String())...)
	cmd.Env = append(cmd.Env, "ACTIONS_RUNNER_INPUT_JITCONFIG="+config, "ACTIONS_RUNNER_HOOK_JOB_STARTED="+filepath.Join(dir, "started.sh"), "WORKSHOP_STARTED="+filepath.Join(dir, "started"))
	return cmd.Run()
}

func native(path string) error {
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer l.Close()
	go func() { io.Copy(io.Discard, os.Stdin); l.Close() }()
	fmt.Println("ready")
	return (relay{token: nativeToken, transport: http.DefaultTransport}).server().Serve(l)
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "native" {
		if err := native(os.Args[2]); errors.Is(err, net.ErrClosed) {
			return
		}
	}
	if len(os.Args) == 2 && os.Args[1] == "runner" && runner() == nil {
		return
	}
	os.Exit(1)
}
