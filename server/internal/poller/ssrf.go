package poller

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

var (
	// ErrInvalidURL indicates a malformed URL or unsupported scheme.
	ErrInvalidURL = errors.New("invalid feed URL")
	// ErrBlockedTarget indicates an SSRF-blocked IP address or host.
	ErrBlockedTarget = errors.New("target IP address is not allowed")
)

var extraBlockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 CGNAT / shared address space
	netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
	netip.MustParsePrefix("240.0.0.0/4"),     // Reserved
}

// NormalizeFeedURL validates an HTTP/HTTPS URL and returns the parsed URL plus canonical string.
func NormalizeFeedURL(raw string) (*url.URL, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, "", fmt.Errorf("%w: empty URL", ErrInvalidURL)
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}

	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, "", fmt.Errorf("%w: scheme must be http or https", ErrInvalidURL)
	}

	hostname := strings.ToLower(u.Hostname())
	if hostname == "" {
		return nil, "", fmt.Errorf("%w: missing host", ErrInvalidURL)
	}

	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}

	u.Scheme = scheme
	if port != "" {
		if strings.Contains(hostname, ":") {
			u.Host = "[" + hostname + "]:" + port
		} else {
			u.Host = hostname + ":" + port
		}
	} else {
		if strings.Contains(hostname, ":") {
			u.Host = "[" + hostname + "]"
		} else {
			u.Host = hostname
		}
	}

	u.Fragment = ""
	if u.Path == "" {
		u.Path = "/"
	}

	return u, u.String(), nil
}

// IsBlockedIP reports whether ip falls into loopback, private, link-local,
// multicast, unspecified, or reserved address ranges.
func IsBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}

	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()

	if !addr.IsValid() ||
		addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsInterfaceLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() ||
		!addr.IsGlobalUnicast() {
		return true
	}

	for _, prefix := range extraBlockedPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// ValidateHostIPs resolves host and rejects it if any returned IP is blocked.
func ValidateHostIPs(ctx context.Context, host string) ([]net.IPAddr, error) {
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return nil, fmt.Errorf("%w: %s", ErrBlockedTarget, host)
	}

	if ip := net.ParseIP(host); ip != nil {
		if IsBlockedIP(ip) {
			return nil, fmt.Errorf("%w: %s", ErrBlockedTarget, ip.String())
		}
		return []net.IPAddr{{IP: ip}}, nil
	}

	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("resolve host %q: %w", host, err)
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("%w: no IP addresses resolved for %q", ErrBlockedTarget, host)
	}

	for _, a := range addrs {
		if IsBlockedIP(a.IP) {
			return nil, fmt.Errorf("%w: %s resolved to %s", ErrBlockedTarget, host, a.IP.String())
		}
	}
	return addrs, nil
}

// NewSSRFProtectedClient constructs an http.Client whose DialContext validates
// every resolved IP against SSRF ranges and connects directly to the validated IP.
func NewSSRFProtectedClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}

	transport := &http.Transport{
		Proxy:                 nil, // Never bypass SSRF controls via an HTTP proxy
		MaxIdleConns:          50,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   timeout,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("split host port %q: %w", addr, err)
			}

			ips, err := ValidateHostIPs(ctx, host)
			if err != nil {
				return nil, err
			}

			var lastErr error
			for _, ipAddr := range ips {
				target := net.JoinHostPort(ipAddr.IP.String(), port)
				conn, err := dialer.DialContext(ctx, network, target)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("%w: unable to dial %s", ErrBlockedTarget, host)
		},
	}

	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			scheme := strings.ToLower(req.URL.Scheme)
			if scheme != "http" && scheme != "https" {
				return fmt.Errorf("%w: redirect to %s", ErrInvalidURL, req.URL.Scheme)
			}
			return nil
		},
	}
}
