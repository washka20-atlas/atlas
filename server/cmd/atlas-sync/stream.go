package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	bolt "go.etcd.io/bbolt"
)

const (
	streamQueue             = 16
	maxStreams              = 128
	streamsPerDeviceProject = 4
	pingPeriod              = 25 * time.Second
	streamTimeout           = 5 * time.Second
)

type client struct {
	device, project string
	delivery        bool
	queue           chan []byte
	cancel          context.CancelFunc
}

func (s *relay) subscribe(peer *client, hash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clients == nil {
		return unavailable
	}
	c := operation{request: request{action: "stream", hash: hash, project: peer.project}, now: s.now()}
	if err := s.db.View(func(tx *bolt.Tx) error { return s.apply(tx, &c) }); err != nil {
		return err
	}
	peer.device = c.actor
	count := 0
	for other := range s.clients {
		if other.project == peer.project && other.device == peer.device {
			count++
		}
	}
	if count >= streamsPerDeviceProject || len(s.clients) >= maxStreams {
		return limited
	}
	s.clients[peer] = struct{}{}
	return nil
}

func (s *relay) stream(w http.ResponseWriter, r *http.Request, hash string, delivery bool) {
	if r.Method != http.MethodGet {
		respond(w, nil, wrongMethod)
		return
	}
	id, ok := strings.CutPrefix(r.URL.RawQuery, "project=")
	if !ok || !isHex(id, idChars) {
		respond(w, nil, invalid)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer := &client{project: id, delivery: delivery, queue: make(chan []byte, streamQueue), cancel: cancel}
	if err := s.subscribe(peer, hash); err != nil {
		respond(w, nil, err)
		return
	}
	defer func() { s.mu.Lock(); delete(s.clients, peer); s.mu.Unlock() }()
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(0)
	ctx = conn.CloseRead(ctx)
	ticker := time.NewTicker(pingPeriod)
	defer ticker.Stop()
	for {
		var data []byte
		select {
		case <-ctx.Done():
			return
		case data = <-peer.queue:
		case <-ticker.C:
		}
		if ctx.Err() != nil {
			return
		}
		timeout, stop := context.WithTimeout(ctx, streamTimeout)
		if data == nil {
			err = conn.Ping(timeout)
		} else {
			err = conn.Write(timeout, websocket.MessageText, data)
		}
		stop()
		if err != nil {
			return
		}
	}
}

func (s *relay) publish(c *operation) {
	raw, err := json.Marshal(c.notice)
	if err != nil {
		log.Printf("Failed to prepare notification: %v", err)
		raw = []byte(`{"type":"changed"}`)
	}
	ephemeral := c.notice.Kind == "presence"
	for peer := range s.clients {
		if peer.project != c.project {
			continue
		}
		if peer.device != c.owner && peer.device != c.state.Member {
			delete(s.clients, peer)
			peer.cancel()
			continue
		}
		if ephemeral && (peer.device == c.actor || (c.delivery && !peer.delivery)) {
			continue
		}
		select {
		case peer.queue <- raw:
		default:
			// Slow clients can resume reading the journal from their last acknowledged position.
			if !ephemeral {
				peer.cancel()
			}
		}
	}
}

func (s *relay) closeStreams() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for peer := range s.clients {
		peer.cancel()
	}
	s.clients = nil
}
