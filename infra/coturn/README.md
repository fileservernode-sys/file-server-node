# ZdexCloud Camera — Coturn STUN/TURN Deployment Guide (Phase 22.3)

## 1. Architecture & Encryption Boundary

- **Purpose:** Provides STUN reflexive address discovery and RFC 5766 TURN relay fallback for ZdexCloud Camera (`P2P` + `TURN_RELAY`, zero SFU in Phase 22).
- **Ephemeral Authentication:** Uses Coturn REST HMAC-SHA1 (`use-auth-secret` + `static-auth-secret`). Anonymous and static long-lived TURN credentials are disabled.
- **Encryption Truthfulness:** Coturn operates strictly at Layer 4 forwarding encrypted DTLS-SRTP media packets between the Android Camera peer and authorized browser viewer. Coturn does not hold DTLS keys and cannot inspect decrypted video, though TURN relay endpoints remain subject to network-metadata visibility.

---

## 2. Firewall & Security Group Ports

Configure host firewall (`ufw`/`nftables`) and cloud security groups explicitly:

| Port(s) | Protocol | Direction | Purpose | Notes |
| --- | --- | --- | --- | --- |
| `3478` | UDP & TCP | Inbound | Standard STUN/TURN control & UDP/TCP relay signaling | Always required |
| `5349` | TCP (& UDP optional) | Inbound | TURNS (TURN over TLS/DTLS) | Required when `TURN_TLS_ENABLED=true` |
| `443` | TCP | Inbound (Optional) | Enterprise firewall bypass TURNS fallback | Requires dedicated secondary public IP or TLS SNI/ALPN stream proxy (`haproxy`/`nginx stream`) forwarding to `5349` if co-hosted with HTTPS |
| `49152–65535` | UDP | Inbound & Outbound | Bounded WebRTC media relay allocations | Must match `TURN_RELAY_MIN_PORT`–`TURN_RELAY_MAX_PORT` |
| `5766` | TCP | **BLOCKED / Disabled** | Coturn CLI Telnet interface | Disabled via `no-cli` in config |
| `8080` | TCP | **BLOCKED / Disabled** | Coturn Web Admin UI | Never enabled (`web-admin` omitted) |

Additional SSRF protections enforced inside `turnserver.conf.template`:
- `no-multicast-peers` and `no-loopback-peers`
- `denied-peer-ip` rules block RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`, `::1`), CGNAT (`100.64.0.0/10`), cloud metadata (`169.254.0.0/16`), and IPv6 ULA/link-local ranges.

---

## 3. Secret Provisioning & Zero-Downtime Rotation

1. Generate a 256-bit secret offline/on secure control host:
   ```bash
   openssl rand -hex 32
   ```
2. Set identical `TURN_SHARED_SECRET` and `TURN_REALM` in:
   - Control Plane Backend secret manager / `.env` (`TURN_SHARED_SECRET`)
   - Coturn node `/etc/coturn/.env` (`TURN_SHARED_SECRET`)
3. Never commit `.env`, TLS private keys, or real production IPs/hostnames to Git.
4. **Rotation Runbook:**
   - Schedule maintenance or dual-node drain: because issued HMAC credentials have a bounded 600-second TTL, rotating `TURN_SHARED_SECRET` invalidates unrefreshed allocations within `<= 600` seconds.
   - To avoid dropping active calls, spin up or drain secondary Coturn node (`COTURN` weighted DNS / multiple `TURN_PUBLIC_HOSTS` entries) before rotating primary secret and updating Backend secret store atomically.

---

## 4. TLS Certificate Requirements (for `TURN_TLS_ENABLED=true`)

1. Provision a valid public CA certificate (e.g., Let's Encrypt) matching your public `TURN_REALM` / `TURN_TLS_HOST`.
2. Mount certificates read-only into `/etc/coturn/certs/fullchain.pem` and `/etc/coturn/certs/privkey.pem`.
3. Ensure `privkey.pem` has strict permissions readable only by the container/service UID (`0400` or `0440` owned by root/coturn group) and configure ACME renewal deploy-hook to restart/SIGHUP `zdexcloud-coturn` without downtime.
