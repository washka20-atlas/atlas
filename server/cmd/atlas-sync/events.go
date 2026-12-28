package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
)

const (
	leaseTTL    = 90 * time.Second
	maxLeases   = 256
	pageCount   = 128
	pageBytes   = 512 << 10
	streamBytes = 24 << 10
	seqSize     = 8
	recordV1    = "1"
	recordField = "X-Atlas-Record"
)

type reservation struct {
	Device string
	Lease  string
	Until  int64
}

type notification struct {
	Kind   string `json:"type,omitempty"`
	Seq    uint64 `json:"seq,omitempty"`
	Device string `json:"device,omitempty"`
	Epoch  uint64 `json:"epoch,omitempty"`
	Op     string `json:"op,omitempty"`
	Body   string `json:"body,omitempty"`
}

func (c *operation) holdsLease() bool {
	current, ok := c.state.Leases[c.target]
	return ok && current.Device == c.actor && current.Lease == c.lease && current.Until > c.now.UnixNano()
}

func (c *operation) reserve() error {
	if c.epoch != c.state.Epoch {
		return wrongEpoch
	}
	if c.state.Leases == nil {
		c.state.Leases = make(map[string]reservation)
	}
	entries := c.state.Leases
	for target, r := range entries {
		if r.Until <= c.now.UnixNano() {
			delete(entries, target)
		}
	}
	_, busy := entries[c.target]
	if (busy || c.action == "unlock") && !c.holdsLease() {
		return wrongLease
	}
	if c.action == "unlock" {
		delete(entries, c.target)
	} else {
		if !busy && len(entries) >= maxLeases {
			return limited
		}
		entries[c.target] = reservation{c.actor, c.lease, c.now.Add(leaseTTL).UnixNano()}
	}
	return saveProject(c.bucket, c.state)
}

func (c *operation) duplicate(events *bolt.Bucket, seq []byte) error {
	var event notification
	if err := json.Unmarshal(events.Get(seq), &event); err != nil {
		return fmt.Errorf("read previous operation: %w", err)
	}
	if event.Op != c.op || event.Device != c.actor || event.Body != c.body {
		return conflict
	}
	if c.permission != ownerRole && event.Seq <= c.state.Start {
		return conflict
	}
	c.result = map[string]uint64{"seq": event.Seq}
	return nil
}

func (c *operation) push(maxBytes int64) error {
	events := c.bucket.Bucket(eventsBucket)
	ops := c.bucket.Bucket(opsBucket)
	// Retries can recover a lost acknowledgement even after the lease expires.
	if previous := ops.Get([]byte(c.op)); previous != nil {
		return c.duplicate(events, previous)
	}
	if c.epoch != c.state.Epoch {
		return wrongEpoch
	}
	if c.target != "" && !c.holdsLease() {
		return wrongLease
	}
	if c.permission != ownerRole && events.Sequence() == c.state.Start {
		return needSnapshot
	}
	if events.Tx().Size()+int64(len(c.body)) > maxBytes {
		return storageFull
	}
	seq, err := events.NextSequence()
	if err != nil {
		return fmt.Errorf("allocate event sequence number: %w", err)
	}
	event := notification{Seq: seq, Device: c.actor, Epoch: c.epoch, Op: c.op, Body: c.body}
	raw, err := json.Marshal(event)
	if err != nil {
		return fmt.Errorf("encode event: %w", err)
	}
	key := binary.BigEndian.AppendUint64(nil, seq)
	if err = events.Put(key, raw); err != nil {
		return fmt.Errorf("save event: %w", err)
	}
	if err = ops.Put([]byte(c.op), key); err != nil {
		return fmt.Errorf("save operation sequence number: %w", err)
	}
	c.result = map[string]uint64{"seq": seq}
	c.notice.Kind = "changed"
	if len(raw) <= streamBytes {
		c.notice = event
		c.notice.Kind = "event"
	}
	return nil
}

type pullPage []byte

type recordTail struct {
	header string
	body   pullPage
}

func (c *operation) pullRecord(raw []byte, latest uint64) error {
	var event notification
	if err := json.Unmarshal(raw, &event); err != nil {
		return fmt.Errorf("read encrypted record: %w", err)
	}
	if event.Seq != c.after+1 || len(event.Body) > maxEvent {
		return conflict
	}
	if event.Epoch != c.state.Epoch || len(event.Body) <= pageBytes {
		if c.record != recordV1 {
			return conflict
		}
		c.result = pullPage(fmt.Appendf(nil, "{\"events\":[%s],\"latest\":%d}\n", raw, latest))
		return nil
	}
	// latest can advance between retries. Only the stored record identifies the prefix.
	key := fmt.Sprintf("%s %d %d %s %s %d %s ", recordV1, event.Epoch, event.Seq, event.Op,
		event.Device, len(event.Body), digest(event.Body))
	offset := 0
	if c.record != recordV1 {
		rawOffset, ok := strings.CutPrefix(c.record, key)
		if !ok {
			return conflict
		}
		value, err := strconv.ParseUint(rawOffset, 10, 32)
		if err != nil || value == 0 || value >= uint64(len(event.Body)) {
			return invalid
		}
		offset = int(value)
	}
	c.result = recordTail{fmt.Sprintf("%s%d %d", key, offset, latest), pullPage(event.Body[offset:])}
	return nil
}

func (c *operation) pull() error {
	events := c.bucket.Bucket(eventsBucket)
	latest := events.Sequence()
	parts := [][]byte{[]byte(`{"events":[`)}
	after := c.after
	if c.permission != ownerRole {
		after = max(after, c.state.Start)
	}
	resuming := c.record != "" && c.record != recordV1
	if resuming && (after != c.after || after >= latest) {
		return conflict
	}
	if after < latest {
		cursor := events.Cursor()
		count, size := 0, 0
		start := binary.BigEndian.AppendUint64(nil, after+1)
		for k, v := cursor.Seek(start); k != nil; k, v = cursor.Next() {
			if count == pageCount || count > 0 && size+len(v) > pageBytes {
				break
			}
			if len(k) != seqSize || binary.BigEndian.Uint64(k) != after+1 || !json.Valid(v) {
				return errors.New("corrupt journal sequence")
			}
			if count == 0 && c.record != "" && after == c.after && len(v) > pageBytes {
				return c.pullRecord(v, latest)
			}
			if resuming {
				return conflict
			}
			if count > 0 {
				parts = append(parts, []byte(","))
			}
			parts = append(parts, v)
			count++
			size += len(v)
			after++
		}
		if count == 0 {
			return errors.New("missing journal event")
		}
	}
	parts = append(parts, fmt.Appendf(nil, "],\"latest\":%d}\n", latest))
	// Copy the validated records once, before the read transaction releases their storage.
	c.result = pullPage(bytes.Join(parts, nil))
	return nil
}
