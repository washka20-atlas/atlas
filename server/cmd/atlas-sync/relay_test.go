package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type object = map[string]any

var (
	admin      = strings.Repeat("a", 64)
	guest      = strings.Repeat("b", 64)
	ownerKey   = strings.Repeat("1", 64)
	guestKey   = strings.Repeat("2", 64)
	board      = strings.Repeat("3", 32)
	invitation = strings.Repeat("4", 32)
	firstOp    = strings.Repeat("5", 32)
	secondOp   = strings.Repeat("6", 32)
	payload    = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0xab}, 64))
)

func TestTwoDevices(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	project := object{"project": board}
	old := object{"project": board, "op": firstOp, "epoch": 1, "body": payload}
	f.post(t, admin, "push", old, 200)
	f.invite(t, "editor")
	f.post(t, guest, "pull", object{"project": board, "after": 0}, 403)
	f.post(t, admin, "accept", object{"project": board, "device": guestKey}, 200)
	snapshot := object{"project": board, "op": secondOp, "epoch": 1, "body": payload}
	f.post(t, guest, "push", snapshot, 409)
	stream := f.stream(t, guest)
	if got := f.post(t, admin, "push", snapshot, 200)["seq"]; got != float64(2) {
		t.Fatalf("seq %v", got)
	}
	msg := readMessage(t, stream)
	if msg["type"] != "event" || msg["device"] != ownerKey || msg["body"] != payload {
		t.Fatal(msg)
	}
	f.post(t, admin, "presence", object{"project": board, "epoch": 1, "body": payload}, 200)
	if msg = readMessage(t, stream); msg["type"] != "presence" || msg["device"] != ownerKey {
		t.Fatal(msg)
	}
	f.stop(t)
	f = startFixture(t, f.cfg.dir)
	if got := f.post(t, admin, "push", snapshot, 200)["seq"]; got != float64(2) {
		t.Fatalf("retry created a duplicate event, seq=%v", got)
	}
	result := f.post(t, guest, "pull", object{"project": board, "after": 0}, 200)
	events := result["events"].([]any)
	if len(events) != 1 || events[0].(object)["op"] != secondOp || result["latest"] != float64(2) {
		t.Fatal(result)
	}
	stream = f.stream(t, guest)
	f.post(t, admin, "revoke", object{"project": board, "device": guestKey}, 200)
	f.post(t, guest, "status", project, 403)
	f.post(t, guest, "pull", object{"project": board, "after": 0}, 403)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := stream.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("expected the stream to close, got %v", err)
	}
	if got := f.post(t, admin, "status", project, 200)["epoch"]; got != float64(2) {
		t.Fatalf("epoch %v", got)
	}
}

func TestJoinBlobCodecs(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name    string
		headers []string
		want    bool
	}{
		{"legacy", nil, false},
		{"supported", []string{"zstd-v1"}, true},
		{"wrong case", []string{"ZSTD-v1"}, false},
		{"unknown version", []string{"zstd-v2"}, false},
		{"list", []string{"zstd-v1, other"}, false},
		{"repeated header", []string{"zstd-v1", "zstd-v1"}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			f := startFixture(t, privateDir(t))
			f.register(t)
			f.post(t, admin, "invite", object{"project": board, "invite": invitation, "role": "editor"}, 200)
			joined := f.post(t, guest, "join", object{"project": board, "device": guestKey, "invite": invitation}, 200, tt.headers...)
			if len(joined) != 2 || joined["role"] != "editor" || joined["owner"] != ownerKey {
				t.Fatal(joined)
			}
			pending := f.post(t, guest, "status", object{"project": board}, 200)
			if len(pending) != 2 || pending["role"] != "pending" || pending["owner"] != ownerKey {
				t.Fatal(pending)
			}
			f.checkPending(t, guestKey, tt.want)
		})
	}
}

func TestPendingCodecLifetime(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	data := object{"project": board, "device": guestKey, "invite": invitation}
	f.post(t, admin, "invite", object{"project": board, "invite": invitation, "role": "viewer"}, 200)
	f.post(t, guest, "join", data, 200, "zstd-v1")
	f.stop(t)
	f = startFixture(t, f.cfg.dir)
	f.checkPending(t, guestKey, true)
	// Neither another device nor another token can downgrade a pending device.
	f.post(t, otherToken, "join", data, 403)
	f.post(t, guest, "join", object{"project": board, "device": otherKey, "invite": invitation}, 403)
	f.checkPending(t, guestKey, true)
	// Same device retries on 0.4.8, then upgrades again before confirmation.
	f.post(t, guest, "join", data, 200)
	f.checkPending(t, guestKey, false)
	f.post(t, guest, "join", data, 200, "zstd-v1")
	f.checkPending(t, guestKey, true)
	f.post(t, admin, "invite", object{"project": board, "invite": otherInvite, "role": "editor"}, 200)
	f.checkPending(t, "", false)
	f.post(t, guest, "join", data, 403, "zstd-v1")
	next := object{"project": board, "device": otherKey, "invite": otherInvite}
	f.post(t, otherToken, "join", next, 200)
	f.checkPending(t, otherKey, false)
	f.post(t, otherToken, "join", next, 200, "zstd-v1")
	f.checkPending(t, otherKey, true)
	for range 2 {
		f.post(t, admin, "accept", object{"project": board, "device": otherKey}, 200, "zstd-v1")
	}
	f.checkPending(t, "", false)
	status := f.post(t, otherToken, "status", object{"project": board}, 200)
	if _, ok := status["pending_zstd"]; ok || status["role"] != "editor" {
		t.Fatal(status)
	}
}

func TestAcceptRechecksPendingCodec(t *testing.T) {
	t.Parallel()
	f := startFixture(t, privateDir(t))
	f.register(t)
	f.post(t, admin, "invite", object{"project": board, "invite": invitation, "role": "viewer"}, 200)
	join := object{"project": board, "device": guestKey, "invite": invitation}
	accept := object{"project": board, "device": guestKey}
	f.post(t, guest, "join", join, 200, "zstd-v1")
	f.checkPending(t, guestKey, true)
	// A downgraded guest retries after the owner has picked a snapshot codec.
	f.post(t, guest, "join", join, 200)
	f.post(t, admin, "accept", accept, 409, "zstd-v1")
	f.post(t, guest, "me", object{}, 401)
	f.post(t, guest, "pull", object{"project": board, "after": 0}, 403)
	f.checkPending(t, guestKey, false)
	f.post(t, admin, "accept", accept, 200)
	f.post(t, admin, "accept", accept, 200, "zstd-v1")
	status := f.post(t, guest, "status", object{"project": board}, 200)
	if status["role"] != "viewer" || status["member"] != guestKey {
		t.Fatal(status)
	}
}

func (f *fixture) checkPending(t *testing.T, device string, want bool) {
	t.Helper()
	status := f.post(t, admin, "status", object{"project": board}, 200)
	value, ok := status["pending_zstd"]
	if status["pending"] != device || ok != want || (ok && value != true) {
		t.Fatal(status)
	}
}

type fixture struct {
	cfg    config
	done   chan error
	cancel context.CancelFunc
}

func privateDir(t *testing.T) string {
	t.Helper()
	path, err := os.MkdirTemp("/tmp", "atlas-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(path); err != nil {
			t.Fatal(err)
		}
	})
	return path
}

func startFixture(t *testing.T, dir string) *fixture {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	cfg := config{dir: dir, listen: address, url: "http://" + address, maxBytes: defaultMaxBytes}
	ctx, cancel := context.WithCancel(t.Context())
	f := &fixture{cfg: cfg, done: make(chan error, 1), cancel: cancel}
	go func() { f.done <- serve(ctx, cfg, listener) }()
	t.Cleanup(func() { f.stop(t) })
	if err := healthcheck(cfg); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *fixture) stop(t *testing.T) {
	t.Helper()
	if f.cancel == nil {
		return
	}
	f.cancel()
	f.cancel = nil
	select {
	case err := <-f.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("service failed to stop")
	}
}

func (f *fixture) register(t *testing.T) {
	t.Helper()
	pair, err := localPair(f.cfg.dir)
	if err != nil {
		t.Fatal(err)
	}
	if pair.URL != f.cfg.url || len(pair.Code) != 64 || pair.Expires <= time.Now().Unix() {
		t.Fatal("invalid owner pairing code")
	}
	credentials := object{"code": pair.Code, "device": ownerKey}
	f.post(t, admin, "pair", credentials, 200)
	f.post(t, admin, "pair", credentials, 200)
	f.post(t, guest, "pair", object{"code": pair.Code, "device": guestKey}, 403)
	f.post(t, admin, "create", object{"project": board}, 200)
}

func (f *fixture) invite(t *testing.T, role string) {
	t.Helper()
	f.post(t, admin, "invite", object{"project": board, "invite": invitation, "role": role}, 200)
	data := f.post(t, guest, "join", object{"project": board, "invite": invitation, "device": guestKey}, 200)
	if data["owner"] != ownerKey || data["role"] != role {
		t.Fatal(data)
	}
	pending := f.post(t, guest, "status", object{"project": board}, 200)
	if len(pending) != 2 || pending["role"] != "pending" || pending["owner"] != ownerKey {
		t.Fatal(pending)
	}
}

func (f *fixture) post(t *testing.T, token, action string, data object, status int, codecs ...string) object {
	t.Helper()
	body, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.cfg.url+"/v1/"+action, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	for _, codec := range codecs {
		req.Header.Add("X-Atlas-Blob-Codecs", codec)
	}
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	var result object
	if err = json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != status || status >= 400 && (result["error"] == nil || result["message"] == nil) {
		t.Fatalf("%s: expected %d, got %d %.240s", action, status, response.StatusCode, raw)
	}
	return result
}

func (f *fixture) stream(t *testing.T, token string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws://"+f.cfg.listen+"/v1/stream?project="+board, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func readMessage(t *testing.T, conn *websocket.Conn) object {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	kind, raw, err := conn.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		t.Fatalf("read stream: %v", err)
	}
	var message object
	if err = json.Unmarshal(raw, &message); err != nil {
		t.Fatal(err)
	}
	return message
}
