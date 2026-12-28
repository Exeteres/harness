package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRejectedBeforeAuth(t *testing.T) {
	p := relay{owner: owner, token: func(context.Context) (string, error) { t.Fatal("unexpected token request"); return "", nil }}
	for _, path := range []string{"/other/r/git-upload-pack", "/highstate-io/../git-upload-pack", "/highstate-io/a%2fb/git-upload-pack", "/highstate-io/r/git-receive-pack", "/highstate-io/r/git-upload-pack?x=1"} {
		w := httptest.NewRecorder()
		p.ServeHTTP(w, httptest.NewRequest("POST", path, nil))
		if w.Code != 403 {
			t.Fatal(path, w.Code)
		}
	}
}

func TestRelay(t *testing.T) {
	var c credentials
	status := 200
	p := relay{owner: owner, token: c.token, transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		user, pass, ok := req.BasicAuth()
		if !ok || user != "x-access-token" || pass != c.value.Load().Token || req.URL.String() != "https://github.com/highstate-io/r.git/git-upload-pack" || req.Header.Get("Cookie") != "" || req.Header.Get("Git-Protocol") != "version=2" {
			t.Fatal("incorrect upstream request")
		}
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/x-git-upload-pack-result"}, "Location": {"private"}}, Body: io.NopCloser(strings.NewReader("pack"))}, nil
	})}
	for _, tc := range []struct {
		token          string
		ttl            int64
		upstream, want int
	}{{"fixture", 60, 200, 200}, {"renewed", 60, 302, 502}, {"renewed", 60, 401, 404}, {"expired", -1, 200, 502}} {
		c.value.Store(&grant{Token: tc.token, Expires: time.Now().Unix() + tc.ttl})
		status = tc.upstream
		r := httptest.NewRequest("POST", "/highstate-io/r.git/git-upload-pack", strings.NewReader("0000"))
		r.Header.Set("Git-Protocol", "version=2")
		r.Header.Set("Cookie", "ignored")
		r.Header.Set("Authorization", "ignored")
		w := httptest.NewRecorder()
		p.ServeHTTP(w, r)
		if w.Code != tc.want || w.Header().Get("Location") != "" || (w.Body.String() == "pack") != (tc.want == 200) {
			t.Fatal(w.Code)
		}
	}
}

func TestPush(t *testing.T) {
	for _, tc := range []struct {
		owner string
		write bool
		repo  string
		want  int
	}{
		{"", false, "highstate-io", 403}, {owner, false, owner, 403}, {owner, true, "other", 403}, {owner, true, owner, 200},
	} {
		for _, method := range []string{"GET", "POST"} {
			path, kind := "/info/refs?service=git-receive-pack", "advertisement"
			if method == "POST" {
				path, kind = "/git-receive-pack", "result"
			}
			path = "/" + tc.repo + "/repo.git" + path
			p := relay{owner: tc.owner, allowPush: tc.write, token: func(context.Context) (string, error) {
				if tc.want != 200 {
					t.Fatal("unauthorized grant request")
				}
				return "fixture", nil
			}, transport: roundTrip(func(r *http.Request) (*http.Response, error) {
				if r.Method != method || r.URL.String() != "https://github.com"+path || r.Header.Get("Authorization") == "" {
					t.Fatal("wrong Git endpoint or missing authentication")
				}
				if method == "POST" {
					b, err := io.ReadAll(r.Body)
					if err != nil || string(b) != "pack" || r.ContentLength != -1 {
						t.Fatal("stream not preserved")
					}
				}
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/x-git-receive-pack-" + kind}}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
			})}
			r := httptest.NewRequest(method, path, nil)
			if method == "POST" {
				r.Body = io.NopCloser(strings.NewReader("pack"))
				r.ContentLength = -1
				r.Header.Set("Content-Type", "application/x-git-receive-pack-request")
			}
			w := httptest.NewRecorder()
			p.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatal(method, tc, w.Code)
			}
		}
	}
}
