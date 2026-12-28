package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	defaultData           = "/var/lib/atlas-sync/data"
	defaultListen         = "127.0.0.1:8417"
	adminTimeout          = 3 * time.Second
	headerTimeout         = 5 * time.Second
	requestTimeout        = 30 * time.Second
	idleTimeout           = time.Minute
	stopTimeout           = 10 * time.Second
	maxHeaders            = 16 << 10
	defaultMaxBytes int64 = 4 << 30
)

type config struct {
	dir, listen, url, cert, key string
	maxBytes                    int64
}

func readConfig(dir string) (config, error) {
	c := config{
		dir:      dir,
		listen:   os.Getenv("ATLAS_LISTEN"),
		url:      os.Getenv("ATLAS_PUBLIC_URL"),
		cert:     os.Getenv("ATLAS_TLS_CERT"),
		key:      os.Getenv("ATLAS_TLS_KEY"),
		maxBytes: defaultMaxBytes,
	}
	if c.listen == "" {
		c.listen = defaultListen
	}
	host, port, err := net.SplitHostPort(c.listen)
	if err != nil || !validPort(port) {
		return c, errors.New("ATLAS_LISTEN must include an address and port")
	}
	if raw := os.Getenv("ATLAS_MAX_BYTES"); raw != "" {
		c.maxBytes, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || c.maxBytes <= 0 {
			return c, errors.New("ATLAS_MAX_BYTES must be a positive number of bytes")
		}
	}
	u, err := url.Parse(c.url)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" && u.Path != "/" ||
		u.RawQuery != "" || u.Fragment != "" || u.ForceQuery || strings.ContainsAny(c.url, "#%\\") ||
		strings.HasSuffix(u.Host, ":") || u.Port() != "" && !validPort(u.Port()) {
		return c, errors.New("ATLAS_PUBLIC_URL must include only the scheme, host, and optional port")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLocal(host) && isLocal(u.Hostname()) && c.cert == "") {
		return c, errors.New("use HTTPS or bind both ends to loopback for local HTTP")
	}
	if (c.cert == "") != (c.key == "") {
		return c, errors.New("set ATLAS_TLS_CERT and ATLAS_TLS_KEY together")
	}
	c.url = u.Scheme + "://" + u.Host
	return c, nil
}

func validPort(raw string) bool {
	n, err := strconv.ParseUint(raw, 10, 16)
	return err == nil && n > 0
}

func isLocal(host string) bool {
	return net.ParseIP(host).IsLoopback() || strings.EqualFold(host, "localhost")
}

func healthcheck(c config) error {
	host, port, err := net.SplitHostPort(c.listen)
	if err != nil {
		return fmt.Errorf("parse service address: %w", err)
	}
	if host == "" || host == "0.0.0.0" {
		host = "127.0.0.1"
	}
	if host == "::" {
		host = "::1"
	}
	scheme := "http"
	transport := &http.Transport{DisableKeepAlives: true}
	if c.cert != "" {
		pem, err := os.ReadFile(c.cert)
		if err != nil {
			return fmt.Errorf("read service certificate: %w", err)
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pem) {
			return errors.New("could not parse the service certificate")
		}
		u, err := url.Parse(c.url)
		if err != nil {
			return fmt.Errorf("parse certificate host: %w", err)
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: roots, ServerName: u.Hostname(), MinVersion: tls.VersionTLS12}
		scheme = "https"
	}
	client := http.Client{Timeout: adminTimeout, Transport: transport, CheckRedirect: noRedirect}
	res, err := client.Get(scheme + "://" + net.JoinHostPort(host, port) + "/health")
	if err != nil {
		return fmt.Errorf("request health status: %w", err)
	}
	defer res.Body.Close()
	var result struct{ OK bool }
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&result) != nil || !result.OK {
		return fmt.Errorf("service not ready: HTTP %d", res.StatusCode)
	}
	return nil
}

func noRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func (s *relay) publicServer() *http.Server {
	return &http.Server{
		Handler: s, ReadHeaderTimeout: headerTimeout, ReadTimeout: requestTimeout,
		WriteTimeout: requestTimeout, IdleTimeout: idleTimeout, MaxHeaderBytes: maxHeaders,
	}
}

func serve(ctx context.Context, c config, listener net.Listener) (err error) {
	if c.cert != "" {
		certificate, err := tls.LoadX509KeyPair(c.cert, c.key)
		if err != nil {
			return errors.Join(fmt.Errorf("load service certificate: %w", err), listener.Close())
		}
		listener = tls.NewListener(listener, &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12})
	}
	db, err := openStore(c.dir, "serve")
	if err != nil {
		return errors.Join(err, listener.Close())
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	path, cleanup, err := controlPath(c.dir)
	if err != nil {
		return errors.Join(err, listener.Close())
	}
	defer cleanup()
	socket, err := controlSocket(path)
	if err != nil {
		return errors.Join(err, listener.Close())
	}
	s := newRelay(c, db)
	public := s.publicServer()
	local := &http.Server{Handler: http.HandlerFunc(s.localAPI), ReadHeaderTimeout: adminTimeout,
		ReadTimeout: adminTimeout, WriteTimeout: adminTimeout, IdleTimeout: adminTimeout, MaxHeaderBytes: maxHeaders}
	exits := make(chan error, 2)
	go func() { exits <- local.Serve(socket) }()
	go func() { exits <- public.Serve(listener) }()
	select {
	case <-ctx.Done():
	case err = <-exits:
	}
	stop, cancel := context.WithTimeout(context.Background(), stopTimeout)
	defer cancel()
	s.closeStreams()
	return errors.Join(err, local.Shutdown(stop), public.Shutdown(stop))
}

func run(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: atlas-sync serve | pair | healthcheck | empty | recover")
	}
	dir := os.Getenv("ATLAS_DATA_DIR")
	if dir == "" {
		dir = defaultData
	}
	switch args[0] {
	case "recover", "empty":
		return maintenance(dir, args[0])
	case "pair":
		result, err := localPair(dir)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	case "serve", "healthcheck":
		c, err := readConfig(dir)
		if err != nil {
			return err
		}
		if args[0] == "healthcheck" {
			return healthcheck(c)
		}
		listener, err := net.Listen("tcp", c.listen)
		if err != nil {
			return fmt.Errorf("listen on service port: %w", err)
		}
		return serve(ctx, c, listener)
	default:
		return errors.New("unknown atlas-sync command")
	}
}

// In direct mode, closing the parent pipe stops the service even if the app crashes.
func watchParent(input io.Reader, stop context.CancelFunc) {
	if _, err := io.Copy(io.Discard, input); err != nil {
		log.Printf("Application pipe closed with an error: %v", err)
	}
	stop()
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	if os.Getenv("ATLAS_WATCH_STDIN") == "1" && len(os.Args) == 2 && os.Args[1] == "serve" {
		go watchParent(os.Stdin, cancel)
	}
	err := run(ctx, os.Args[1:])
	cancel()
	if err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
