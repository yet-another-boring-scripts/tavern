package main

import (
	"net"
	"testing"
)

func TestPublicPeer(t *testing.T) {
	for ip, want := range map[string]bool{
		"8.8.8.8": true, "217.60.100.153": true,
		"127.0.0.1": false, "10.1.2.3": false, "172.17.0.1": false, "192.168.0.5": false, "169.254.1.1": false, "100.64.0.9": false, "224.0.0.1": false, "0.0.0.0": false, "::1": false,
	} {
		if got := publicPeer(nil, net.ParseIP(ip)); got != want {
			t.Errorf("publicPeer(%s) = %v, want %v", ip, got, want)
		}
	}
}
