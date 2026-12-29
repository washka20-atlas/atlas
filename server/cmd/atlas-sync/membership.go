package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"time"

	bolt "go.etcd.io/bbolt"
)

const (
	pairTTL       = 10 * time.Minute
	invitationTTL = 15 * time.Minute
	ownerRole     = "owner"
	pendingRole   = "pending"
)

type pairing struct {
	URL     string `json:"url"`
	Code    string `json:"code"`
	Expires int64  `json:"expires"`
}

type operation struct {
	request
	now                      time.Time
	actor, owner, permission string
	bucket                   *bolt.Bucket
	state                    project
	result                   any
	notice                   notification
}

func (s *relay) issueCode() (pairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.db.View(func(tx *bolt.Tx) error {
		if tx.Bucket(metaBucket).Get(adminKey) != nil {
			return conflict
		}
		return nil
	})
	if err != nil {
		return pairing{}, err
	}
	key := make([]byte, keyChars/2)
	rand.Read(key)
	code := hex.EncodeToString(key)
	s.codeHash = digest(code)
	s.codeUntil = s.now().Add(pairTTL).Unix()
	return pairing{s.cfg.url, code, s.codeUntil}, nil
}

func (s *relay) pair(tx *bolt.Tx, c *operation) error {
	if c.owner != "" {
		if c.actor == c.owner && c.device == c.owner {
			return nil
		}
		return invalidCode
	}
	if c.now.Unix() >= s.codeUntil || subtle.ConstantTimeCompare([]byte(s.codeHash), []byte(digest(c.code))) != 1 {
		return invalidCode
	}
	if err := register(tx, c.device, c.hash); err != nil {
		return err
	}
	return tx.Bucket(metaBucket).Put(adminKey, []byte(c.device))
}

func compatible(tx *bolt.Tx, device, hash string) bool {
	d := string(tx.Bucket(tokensBucket).Get([]byte(hash)))
	h := string(tx.Bucket(devicesBucket).Get([]byte(device)))
	return (d == "" && h == "") || (d == device && h == hash)
}

func register(tx *bolt.Tx, device, hash string) error {
	if !compatible(tx, device, hash) {
		return forbidden
	}
	if err := tx.Bucket(tokensBucket).Put([]byte(hash), []byte(device)); err != nil {
		return err
	}
	return tx.Bucket(devicesBucket).Put([]byte(device), []byte(hash))
}

func (s *relay) apply(tx *bolt.Tx, c *operation) error {
	c.actor = string(tx.Bucket(tokensBucket).Get([]byte(c.hash)))
	c.owner = string(tx.Bucket(metaBucket).Get(adminKey))
	switch c.action {
	case "pair":
		return s.pair(tx, c)
	case "me":
		if c.actor == "" {
			return unauthorized
		}
		c.result = map[string]any{"device": c.actor, "owner": c.actor == c.owner}
		return nil
	case "create":
		if c.actor == "" || c.actor != c.owner {
			return forbidden
		}
		return createProject(tx, c.project)
	}
	if err := c.load(tx); err != nil {
		return err
	}
	switch c.action {
	case "join":
		return c.join(tx)
	case "status":
		return c.status()
	}
	if c.permission == "" || c.permission == pendingRole {
		return forbidden
	}
	switch c.action {
	case "invite", "accept", "reject", "revoke":
		return c.membership(tx)
	case "stream":
		return nil
	case "pull":
		return c.pull()
	case "presence":
		if c.epoch != c.state.Epoch {
			return wrongEpoch
		}
		c.notice = notification{Kind: "presence", Device: c.actor, Body: c.body}
		return nil
	}
	if c.permission != ownerRole && c.permission != "editor" {
		return forbidden
	}
	switch c.action {
	case "push":
		return c.push(s.cfg.maxBytes)
	case "lock", "unlock":
		return c.reserve()
	default:
		return invalid
	}
}

func (c *operation) load(tx *bolt.Tx) error {
	c.bucket = tx.Bucket(projectsBucket).Bucket([]byte(c.project))
	if c.bucket == nil || c.owner == "" {
		return forbidden
	}
	state, err := readProject(c.bucket)
	if err != nil {
		return err
	}
	if state.Until <= c.now.Unix() {
		state.clearInvite()
	}
	c.state = state
	switch {
	case c.actor == c.owner:
		c.permission = ownerRole
	case c.actor != "" && c.actor == state.Member:
		c.permission = state.MemberRole
	case c.hash == state.PendingHash && state.Pending != "":
		c.permission = pendingRole
	}
	return nil
}

func (c *operation) status() error {
	switch c.permission {
	case "":
		return forbidden
	case pendingRole:
		c.result = map[string]string{"owner": c.owner, "role": pendingRole}
		return nil
	}
	start := c.state.Start
	if c.permission == ownerRole {
		start = 0
	}
	pendingRoleName := ""
	if c.state.Pending != "" {
		pendingRoleName = c.state.InviteRole
	}
	result := map[string]any{
		"role": c.permission, "owner": c.owner, "epoch": c.state.Epoch,
		"member": c.state.Member, "member_role": c.state.MemberRole,
		"pending": c.state.Pending, "pending_role": pendingRoleName,
		"start": start, "latest": c.bucket.Bucket(eventsBucket).Sequence(),
	}
	if c.permission == ownerRole && c.state.Pending != "" && c.state.PendingZstd {
		result["pending_zstd"] = true
	}
	c.result = result
	return nil
}

func (c *operation) join(tx *bolt.Tx) error {
	p := &c.state
	if p.InviteHash != digest(c.invite) || c.device == c.owner || p.Member != "" || !compatible(tx, c.device, c.hash) {
		return forbidden
	}
	c.result = map[string]string{"owner": c.owner, "role": p.InviteRole}
	if p.Pending != "" {
		if p.Pending != c.device || p.PendingHash != c.hash {
			return forbidden
		}
		// A client may retry the same invitation after a version change.
		if p.PendingZstd == c.zstd {
			return nil
		}
	}
	p.Pending = c.device
	p.PendingHash = c.hash
	p.PendingZstd = c.zstd
	c.notice.Kind = "changed"
	return saveProject(c.bucket, *p)
}

func (c *operation) membership(tx *bolt.Tx) error {
	if c.permission != ownerRole {
		return forbidden
	}
	p := &c.state
	switch c.action {
	case "invite":
		if p.Member != "" {
			return conflict
		}
		invitations := c.bucket.Bucket(invitesBucket)
		hash := digest(c.invite)
		if p.InviteHash == hash && p.InviteRole == c.role {
			return nil
		}
		if invitations.Get([]byte(hash)) != nil {
			return conflict
		}
		if err := invitations.Put([]byte(hash), []byte{1}); err != nil {
			return err
		}
		p.clearInvite()
		p.InviteHash = hash
		p.InviteRole = c.role
		p.Until = c.now.Add(invitationTTL).Unix()
	case "accept":
		if p.Member == c.device {
			return nil
		}
		if p.Pending != c.device || p.Member != "" || (c.zstd && !p.PendingZstd) {
			return conflict
		}
		if err := register(tx, p.Pending, p.PendingHash); err != nil {
			return err
		}
		p.Member = p.Pending
		p.MemberRole = p.InviteRole
		p.Start = c.bucket.Bucket(eventsBucket).Sequence()
		p.clearInvite()
	case "reject":
		p.clearInvite()
	case "revoke":
		if p.Member != c.device {
			return conflict
		}
		p.revoke()
	}
	c.notice.Kind = "changed"
	return saveProject(c.bucket, *p)
}
