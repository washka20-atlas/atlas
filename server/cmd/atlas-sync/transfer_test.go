package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// An unbuffered connection makes a slow reader apply backpressure on every OS.
type pipeListener struct{ conn net.Conn }

func (l *pipeListener) Accept() (net.Conn, error) {
	if l.conn == nil {
		return nil, net.ErrClosed
	}
	c := l.conn
	l.conn = nil
	return c, nil
}

func (*pipeListener) Close() error   { return nil }
func (*pipeListener) Addr() net.Addr { return &net.TCPAddr{} }

type slowReader struct{ io.Reader }

func (r slowReader) Read(p []byte) (int, error) {
	const bytesPerSecond = 50 << 10
	n, err := r.Reader.Read(p[:min(len(p), bytesPerSecond)])
	time.Sleep(time.Second * time.Duration(n) / bytesPerSecond)
	return n, err
}

func transferConnection(t *testing.T, s *relay) net.Conn {
	t.Helper()
	server, client := net.Pipe()
	t.Cleanup(func() { client.Close() })
	if err := s.publicServer().Serve(&pipeListener{server}); !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	return client
}

func sendTransfer(t *testing.T, conn net.Conn, cfg config, action, key string, data object) *http.Response {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, cfg.url+"/v1/"+action, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	if action == "push" {
		req.Body = io.NopCloser(slowReader{req.Body})
	}
	if err := req.Write(conn); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	if res.StatusCode != http.StatusOK {
		t.Fatalf("%s: HTTP %d", action, res.StatusCode)
	}
	return res
}

func TestJournalTransferTimeouts(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	f.invite(t, "editor")
	f.post(t, admin, "accept", object{"project": board, "device": guestKey}, 200)
	large := strings.Repeat("A", 3<<20)
	f.post(t, admin, "push", object{"project": board, "op": firstOp, "epoch": 1, "body": large}, 200)
	f.stop(t)
	db, err := openStore(f.cfg.dir, "serve")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	run := func(name string, check func(*testing.T, *relay, net.Conn)) {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := newRelay(f.cfg, db)
				check(t, s, transferConnection(t, s))
			})
		})
	}
	run("slow push", func(t *testing.T, s *relay, conn net.Conn) {
		start := time.Now()
		push := object{"project": board, "op": secondOp, "epoch": 1, "body": large}
		ack := sendTransfer(t, conn, s.cfg, "push", guest, push)
		var result struct{ Seq uint64 }
		if err := json.NewDecoder(ack.Body).Decode(&result); err != nil || result.Seq != 2 || time.Since(start) <= requestTimeout {
			t.Fatalf("push took %v, seq %d, error %v", time.Since(start), result.Seq, err)
		}
	})
	run("slow pull", func(t *testing.T, s *relay, conn net.Conn) {
		start := time.Now()
		pull := sendTransfer(t, conn, s.cfg, "pull", guest, object{"project": board, "after": 0})
		raw, err := io.ReadAll(slowReader{pull.Body})
		if err != nil || time.Since(start) <= requestTimeout || int64(len(raw)) != pull.ContentLength {
			t.Fatalf("pull took %v, received %d of %d bytes, error %v", time.Since(start), len(raw), pull.ContentLength, err)
		}
		var page struct{ Events []notification }
		if err := json.Unmarshal(raw, &page); err != nil || len(page.Events) != 1 || page.Events[0].Seq != 1 || page.Events[0].Body != large {
			t.Fatalf("incomplete journal event: %v", err)
		}
	})
	for _, action := range []string{"push", "pull"} {
		run("stalled "+action, func(t *testing.T, s *relay, conn net.Conn) {
			checkStalledTransfer(t, s, conn, action)
		})
	}
}

func checkStalledTransfer(t *testing.T, s *relay, conn net.Conn, action string) {
	t.Helper()
	if action == "push" {
		_, err := fmt.Fprintf(conn, "POST /v1/push HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{", s.cfg.listen, guest)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(requestTimeout / 2)
		if _, err := io.WriteString(conn, " "); err != nil {
			t.Fatal(err)
		}
	} else {
		pull := sendTransfer(t, conn, s.cfg, "pull", guest, object{"project": board, "after": 0})
		time.Sleep(requestTimeout / 2)
		if _, err := io.CopyN(io.Discard, pull.Body, transferBlock); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(requestTimeout - time.Second)
	synctest.Wait()
	if len(s.transfers) != 1 {
		t.Fatal("transfer ended before the idle deadline")
	}
	time.Sleep(2 * time.Second)
	synctest.Wait()
	if len(s.transfers) != 0 {
		t.Fatal("stalled transfer did not release its slot")
	}
}

func TestPullPageTarget(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	for i, kib := range []int{255, 255, 2} {
		f.post(t, admin, "push", object{"project": board, "epoch": 1, "op": fmt.Sprintf("%032x", i), "body": strings.Repeat("A", kib<<10)}, 200)
	}
	for after, count := range map[int]int{0: 2, 2: 1} {
		page := f.post(t, admin, "pull", object{"project": board, "after": after}, 200)
		events := page["events"].([]any)
		if page["latest"] != float64(3) || len(events) != count || events[0].(object)["seq"] != float64(after+1) {
			t.Fatalf("after %d, got %d events up to %v", after, len(events), page["latest"])
		}
	}
}

func TestResumeEncryptedBody(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	body := strings.Repeat("ABCD", maxEvent/4)
	f.post(t, admin, "push", object{"project": board, "op": firstOp, "epoch": 1, "body": body}, 200)
	f.invite(t, "viewer")
	f.post(t, admin, "accept", object{"project": board, "device": guestKey}, 200)
	f.post(t, admin, "push", object{"project": board, "op": secondOp, "epoch": 1, "body": body}, 200)
	pull := func(after int, record string, want int) (string, string) {
		t.Helper()
		data := fmt.Sprintf(`{"project":"%s","after":%d}`, board, after)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.cfg.url+"/v1/pull", strings.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+guest)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Atlas-Record", record)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != want {
			t.Fatalf("HTTP %d, want %d, error %v", res.StatusCode, want, err)
		}
		return res.Header.Get("X-Atlas-Record"), string(raw)
	}
	identity := fmt.Sprintf("1 1 2 %s %s %d %s ", secondOp, ownerKey, len(body), digest(body))
	header, raw := pull(1, "1", 200)
	if header != identity+"0 2" || raw != body {
		t.Fatal("expected a single encrypted body")
	}
	f.post(t, admin, "push", object{"project": board, "op": strings.Repeat("7", idChars), "epoch": 1, "body": payload}, 200)
	header, raw = pull(1, identity+"12345", 200)
	if header != identity+"12345 3" || raw != body[12345:] {
		t.Fatal("latest changed the resumed bytes")
	}
	for _, invalid := range []string{"0", "-1", "1.5", "4194304", "999999999999999999999999"} {
		pull(1, identity+invalid, 400)
	}
	for _, stale := range []string{
		strings.Replace(identity, "1 1 2", "1 2 2", 1),
		strings.Replace(identity, "1 1 2", "1 1 1", 1),
		strings.Replace(identity, secondOp, firstOp, 1),
	} {
		pull(1, stale+"1", 409)
	}
	pull(0, identity+"1", 409)
	pull(2, identity+"1", 409)
	f.post(t, admin, "revoke", object{"project": board, "device": guestKey}, 200)
	pull(1, identity+"1", 403)
}
