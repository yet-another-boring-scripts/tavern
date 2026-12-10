// Tavern TURN relay: lets WebRTC calls work behind symmetric NAT and mobile CGNAT.
// Credentials are the usual "REST" scheme: username = expiry unix time, password = base64(HMAC-SHA1(secret, username)).
// Tavern's server.mjs issues them (TURN_SECRET), this program only checks them.
package main

import (
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"github.com/pion/turn/v4"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func port(k, d string) uint16 {
	n, err := strconv.ParseUint(env(k, d), 10, 16)
	if err != nil {
		log.Fatalf("%s must be a port number", k)
	}
	return uint16(n)
}

var cgnat = &net.IPNet{IP: net.IPv4(100, 64, 0, 0), Mask: net.CIDRMask(10, 32)}

// peers must be public hosts: otherwise a call participant could use the relay to reach loopback, the docker host or the LAN
func publicPeer(_ net.Addr, ip net.IP) bool {
	return !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() || cgnat.Contains(ip))
}

func main() {
	secret := os.Getenv("TURN_SECRET")
	public := net.ParseIP(os.Getenv("TURN_PUBLIC_IP"))
	if secret == "" || public == nil {
		log.Fatal("set TURN_SECRET and TURN_PUBLIC_IP (the address clients reach this relay at)")
	}
	listen := ":" + env("TURN_PORT", "3478")
	gen := &turn.RelayAddressGeneratorPortRange{RelayAddress: public, Address: "0.0.0.0", MinPort: port("TURN_MIN_PORT", "49160"), MaxPort: port("TURN_MAX_PORT", "49259")}

	udp, err := net.ListenPacket("udp4", listen)
	if err != nil {
		log.Fatal(err)
	}
	tcp, err := net.Listen("tcp4", listen)
	if err != nil {
		log.Fatal(err)
	}
	s, err := turn.NewServer(turn.ServerConfig{
		Realm:             env("TURN_REALM", "tavern"),
		AuthHandler:       turn.LongTermTURNRESTAuthHandler(secret, nil),
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: gen, PermissionHandler: publicPeer}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: tcp, RelayAddressGenerator: gen, PermissionHandler: publicPeer}},
	})
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("turn on %s (udp+tcp), relay %s ports %d-%d", listen, public, gen.MinPort, gen.MaxPort)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	_ = s.Close()
}
