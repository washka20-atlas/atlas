package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func (f *fixture) reportRequest(t *testing.T, token, action string, data object, status int, versions ...string) http.Header {
	t.Helper()
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.cfg.url+"/v1/"+action, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	for _, v := range versions {
		req.Header.Add("X-Atlas-Delivery-Reports", v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if _, err = io.Copy(io.Discard, res.Body); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != status {
		t.Fatalf("%s: expected %d, got %d", action, status, res.StatusCode)
	}
	return res.Header
}

func (f *fixture) reportStream(t *testing.T, token, project string, status int, versions ...string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	headers := http.Header{"Authorization": {"Bearer " + token}}
	for _, v := range versions {
		headers.Add("X-Atlas-Delivery-Reports", v)
	}
	conn, res, err := websocket.Dial(ctx, "ws://"+f.cfg.listen+"/v1/stream?project="+project, &websocket.DialOptions{HTTPHeader: headers})
	if conn != nil {
		t.Cleanup(func() { conn.CloseNow() })
	}
	if res == nil || res.StatusCode != status || (status == 101) != (err == nil) {
		t.Fatalf("expected upgrade status %d, response %v, error %v", status, res, err)
	}
	return conn
}

func TestDeliveryReportsAreOptInPerStreamAndEphemeral(t *testing.T) {
	t.Parallel()
	dir := privateDir(t)
	f := startFixture(t, dir)
	f.register(t)
	f.invite(t, "viewer")
	report := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x41}, 64))
	data := object{"project": board, "epoch": 1, "body": report}
	f.reportRequest(t, guest, "presence", data, 403, "1")
	f.reportStream(t, guest, board, 403, "1")
	f.post(t, admin, "accept", object{"project": board, "device": guestKey}, 200)
	f.post(t, admin, "create", object{"project": otherBoard}, 200)
	for _, token := range []string{admin, guest} {
		headers := f.reportRequest(t, token, "status", object{"project": board}, 200)
		for _, name := range []string{"X-Atlas-Path-Reports", "X-Atlas-Delivery-Reports"} {
			if values := headers.Values(name); len(values) != 1 || values[0] != "1" {
				t.Fatalf("missing status capability: %s", name)
			}
		}
	}
	denied := f.reportRequest(t, otherToken, "status", object{"project": board}, 403)
	if denied.Get("X-Atlas-Delivery-Reports") != "" {
		t.Fatal("failed status advertised delivery reports")
	}
	owner := f.reportStream(t, admin, board, 101, "1")
	sibling := f.reportStream(t, admin, otherBoard, 101, "1")
	legacy := f.stream(t, guest)
	current := f.reportStream(t, guest, board, 101, "1")
	f.reportRequest(t, guest, "presence", object{"project": otherBoard, "epoch": 1, "body": report}, 403, "1")
	f.reportRequest(t, guest, "presence", object{"project": board, "epoch": 2, "body": report}, 409, "1")
	for _, bad := range [][]string{{""}, {"2"}, {"1, 1"}, {"1", "1"}, {"0", "1"}} {
		f.reportRequest(t, admin, "presence", data, 400, bad...)
		f.reportStream(t, guest, board, 400, bad...)
	}
	// A normal presence and a journal event serve as ordering barriers. No sleeps
	// or timed-out WebSocket reads are needed to prove that a stream saw no report.
	f.reportRequest(t, admin, "presence", data, 200, "1")
	f.post(t, admin, "presence", object{"project": board, "epoch": 1, "body": payload}, 200)
	f.reportRequest(t, guest, "presence", data, 200, "1")
	f.post(t, admin, "push", object{"project": board, "epoch": 1, "op": firstOp, "body": payload}, 200)
	f.post(t, admin, "push", object{"project": otherBoard, "epoch": 1, "op": secondOp, "body": payload}, 200)
	expect := func(conn *websocket.Conn, device, body string) {
		t.Helper()
		msg := readMessage(t, conn)
		if len(msg) != 3 || msg["type"] != "presence" || msg["device"] != device || msg["body"] != body {
			t.Fatal(msg)
		}
	}
	expect(current, ownerKey, report)
	expect(current, ownerKey, payload)
	expect(legacy, ownerKey, payload)
	expect(owner, guestKey, report)
	for _, stream := range []*websocket.Conn{owner, legacy, current, sibling} {
		msg := readMessage(t, stream)
		if msg["type"] != "event" || msg["seq"] != float64(1) || msg["body"] != payload {
			t.Fatal(msg)
		}
	}
	f.post(t, admin, "revoke", object{"project": board, "device": guestKey}, 200)
	f.reportRequest(t, guest, "presence", data, 403, "1")
	f.stop(t)
	raw, err := os.ReadFile(filepath.Join(dir, dataFile))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte(report)) {
		t.Fatal("delivery report persisted")
	}
}
