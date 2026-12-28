package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const maxPost = 16 << 20

var repository = regexp.MustCompile(`^/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9_.-]{1,104})$`)

type relay struct {
	owner     string
	allowPush bool
	token     func(context.Context) (string, error)
	transport http.RoundTripper
}

func nativeToken(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "auth", "token", "--hostname", "github.com")
	cmd.Dir = "/"
	b, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return "", nil
	} // Anonymous public repositories.
	return strings.TrimSpace(string(b)), err
}

func (p relay) server() *http.Server {
	return &http.Server{Handler: p, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 120 * time.Second, IdleTimeout: 30 * time.Second, ErrorLog: log.New(io.Discard, "", 0)}
}

// Match the raw request target before authentication. Build a fresh upstream
// request and use RoundTrip so redirects and client credentials never propagate.
func (p relay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	service := "git-upload-pack"
	if p.allowPush && p.owner != "" && strings.HasSuffix(r.RequestURI, "git-receive-pack") {
		service = "git-receive-pack"
	}
	suffix, kind := "/info/refs?service="+service, "advertisement"
	if r.Method == http.MethodPost {
		suffix, kind = "/"+service, "result"
	} else if r.Method != http.MethodGet {
		w.WriteHeader(403)
		return
	}
	repo, ok := strings.CutSuffix(r.RequestURI, suffix)
	parts := repository.FindStringSubmatch(repo)
	if !ok || parts == nil || p.owner != "" && !strings.EqualFold(parts[1], p.owner) {
		w.WriteHeader(403)
		return
	}
	switch strings.TrimSuffix(parts[2], ".git") {
	case "", ".", "..":
		w.WriteHeader(403)
		return
	}
	var body io.Reader
	if r.Method == http.MethodPost {
		if service == "git-receive-pack" {
			// Git streams large pushes with chunked encoding. Require the Git
			// media type and stream the pack without buffering it in memory.
			if r.Header.Get("Content-Type") != "application/x-git-receive-pack-request" {
				w.WriteHeader(http.StatusUnsupportedMediaType)
				return
			}
		} else if r.ContentLength < 0 || r.ContentLength > maxPost {
			w.WriteHeader(413)
			return
		}
		body = r.Body
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, r.Method, "https://github.com"+repo+suffix, body)
	if err != nil {
		w.WriteHeader(400)
		return
	}
	if body != nil {
		req.ContentLength = r.ContentLength
		req.Header.Set("Content-Type", "application/x-"+service+"-request")
		if r.Header.Get("Content-Encoding") == "gzip" {
			req.Header.Set("Content-Encoding", "gzip")
		}
	}
	if v := r.Header.Get("Git-Protocol"); v == "version=1" || v == "version=2" {
		req.Header.Set("Git-Protocol", v)
	}
	token, err := p.token(ctx)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	if token != "" {
		req.SetBasicAuth("x-access-token", token)
	}
	resp, err := p.transport.RoundTrip(req)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	defer resp.Body.Close()
	mime := "application/x-" + service + "-" + kind
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != mime {
		switch resp.StatusCode {
		case 401, 403, 404:
			w.WriteHeader(404)
		default:
			w.WriteHeader(502)
		}
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "no-store")
	if _, err = io.Copy(w, resp.Body); err != nil {
		panic(http.ErrAbortHandler)
	}
}
