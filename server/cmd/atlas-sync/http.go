package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	bolt "go.etcd.io/bbolt"
)

const (
	maxRequests       = 16
	maxTransfers      = 4
	transferBlock     = 16 << 10
	requestsPerSecond = 120
	joinsPerSecond    = 10
	burstSeconds      = 2
)

type relay struct {
	cfg                       config
	db                        *bolt.DB
	now                       func() time.Time
	mu                        sync.Mutex
	codeHash                  string
	codeUntil                 int64
	clients                   map[*client]struct{}
	requests                  chan struct{}
	transfers                 chan struct{}
	admin, members, bootstrap budget
}

type budget struct {
	mu        sync.Mutex
	last      time.Time
	remaining float64
}

func (b *budget) allow(now time.Time, rate float64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.remaining = min(rate*burstSeconds, b.remaining+max(0, now.Sub(b.last).Seconds())*rate)
	b.last = now
	if b.remaining < 1 {
		return false
	}
	b.remaining--
	return true
}

func newRelay(cfg config, db *bolt.DB) *relay {
	return &relay{cfg: cfg, db: db, now: time.Now, clients: make(map[*client]struct{}),
		requests: make(chan struct{}, maxRequests), transfers: make(chan struct{}, maxTransfers)}
}

type transferBody struct {
	io.Reader
	control *http.ResponseController
}

func (body transferBody) Read(buf []byte) (int, error) {
	deadline := time.Now().Add(requestTimeout)
	if err := body.control.SetReadDeadline(deadline); err != nil {
		return 0, fmt.Errorf("set transfer read deadline: %w", err)
	}
	// net/http starts the response deadline as soon as the headers arrive.
	if err := body.control.SetWriteDeadline(deadline); err != nil {
		return 0, fmt.Errorf("set acknowledgement deadline: %w", err)
	}
	return body.Reader.Read(buf[:min(len(buf), transferBlock)])
}

func (page pullPage) write(w http.ResponseWriter) error {
	w.Header().Set("Content-Length", strconv.Itoa(len(page)))
	control := http.NewResponseController(w)
	for block := range slices.Chunk(page, transferBlock) {
		if err := control.SetWriteDeadline(time.Now().Add(requestTimeout)); err != nil {
			return fmt.Errorf("set transfer write deadline: %w", err)
		}
		if _, err := w.Write(block); err != nil {
			return fmt.Errorf("write journal page: %w", err)
		}
	}
	return nil
}

func respond(w http.ResponseWriter, data any, err error) {
	status := http.StatusOK
	if err != nil {
		var failure *apiError
		if !errors.As(err, &failure) {
			log.Printf("Journal error: %v", err)
			failure = unavailable
		}
		status = failure.status
		data = failure
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "1")
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if record, ok := data.(recordTail); ok {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set(recordField, record.header)
		data = record.body
	}
	if page, ok := data.(pullPage); ok {
		err = page.write(w)
	} else {
		w.WriteHeader(status)
		err = json.NewEncoder(w).Encode(data)
	}
	if err != nil {
		log.Printf("Failed to send response: %v", err)
	}
}

func (s *relay) admit(hash, path string) error {
	return s.db.View(func(tx *bolt.Tx) error {
		device := string(tx.Bucket(tokensBucket).Get([]byte(hash)))
		limit, rate := &s.members, requestsPerSecond
		switch {
		case device == "":
			limit, rate = &s.bootstrap, joinsPerSecond
		case device == string(tx.Bucket(metaBucket).Get(adminKey)):
			limit = &s.admin
		}
		if !limit.allow(s.now(), float64(rate)) {
			return limited
		}
		if device == "" && (path == "/v1/push" || path == "/v1/pull") {
			return forbidden
		}
		return nil
	})
}

const deliveryHeader = "X-Atlas-Delivery-Reports"

func (s *relay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.URL.EscapedPath() != r.URL.Path || r.URL.ForceQuery {
		respond(w, nil, invalid)
		return
	}
	if r.URL.Path == "/health" && r.URL.RawQuery == "" {
		if r.Method != http.MethodGet {
			respond(w, nil, wrongMethod)
			return
		}
		respond(w, map[string]bool{"ok": true}, s.db.View(checkSchema))
		return
	}
	_, host, _ := strings.Cut(s.cfg.url, "://")
	if !strings.EqualFold(host, r.Host) {
		respond(w, nil, wrongHost)
		return
	}
	if len(r.Header.Values("Origin")) > 0 {
		respond(w, nil, forbidden)
		return
	}
	hash := token(r.Header)
	if hash == "" {
		respond(w, nil, unauthorized)
		return
	}
	if err := s.admit(hash, r.URL.Path); err != nil {
		respond(w, nil, err)
		return
	}
	// Never downgrade an unrecognized report to a legacy presence broadcast.
	var delivery bool
	if r.URL.Path == "/v1/stream" || r.URL.Path == "/v1/presence" {
		values := r.Header.Values(deliveryHeader)
		if len(values) > 1 || (len(values) == 1 && values[0] != "1") {
			respond(w, nil, invalid)
			return
		}
		delivery = len(values) == 1
	}
	if r.URL.Path == "/v1/stream" {
		s.stream(w, r, hash, delivery)
		return
	}
	action, prefixed := strings.CutPrefix(r.URL.Path, "/v1/")
	if _, ok := requiredFields[action]; !prefixed || !ok {
		respond(w, nil, missing)
		return
	}
	if r.Method != http.MethodPost {
		respond(w, nil, wrongMethod)
		return
	}
	if r.URL.RawQuery != "" {
		respond(w, nil, invalid)
		return
	}
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || r.Header.Get("Content-Encoding") != "" {
		respond(w, nil, wrongType)
		return
	}
	s.post(w, r, request{action: action, hash: hash, delivery: delivery})
}

func (s *relay) post(w http.ResponseWriter, r *http.Request, in request) {
	slots := s.requests
	limit := int64(maxControl)
	transfer := in.action == "push" || in.action == "pull"
	if transfer {
		slots = s.transfers
		if in.action == "push" {
			limit += maxEvent
		}
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		respond(w, nil, limited)
		return
	}
	if r.ContentLength > limit {
		respond(w, nil, tooLarge)
		return
	}
	var body io.Reader = http.MaxBytesReader(w, r.Body, limit)
	if transfer {
		body = transferBody{body, http.NewResponseController(w)}
	}
	if err := in.read(body); err != nil {
		respond(w, nil, err)
		return
	}
	if values := r.Header.Values(recordField); in.action == "pull" && len(values) != 0 {
		if len(values) != 1 || values[0] == "" || len(values[0]) > maxControl {
			respond(w, nil, invalid)
			return
		}
		in.record = values[0]
	}
	if in.action == "join" || in.action == "accept" {
		values := r.Header.Values("X-Atlas-Blob-Codecs")
		in.zstd = len(values) == 1 && values[0] == "zstd-v1"
	}
	value, err := s.execute(in)
	if in.action == "status" && err == nil {
		w.Header().Set("X-Atlas-Path-Reports", "1")
		w.Header().Set(deliveryHeader, "1")
	}
	respond(w, value, err)
}

func (s *relay) execute(in request) (any, error) {
	// Stream subscriptions, access changes, and publications follow transaction order.
	s.mu.Lock()
	defer s.mu.Unlock()
	c := operation{request: in, now: s.now(), result: map[string]bool{"ok": true}}
	run := s.db.Update
	switch in.action {
	case "status", "me", "pull", "presence":
		run = s.db.View
	}
	if err := run(func(tx *bolt.Tx) error { return s.apply(tx, &c) }); err != nil {
		return nil, err
	}
	if in.action == "pair" {
		s.codeHash = ""
		s.codeUntil = 0
	}
	if c.notice.Kind != "" {
		s.publish(&c)
	}
	return c.result, nil
}
