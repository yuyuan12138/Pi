# [project:piagents] pi-web-bridge delivery chain — revive + auto-restart upgrade

**Date:** 2026-11-30 · **Executor:** background repair subagent · **Trigger:** chain dead after Mac reboot (root cause: no process manager — all tunnel/relay pieces were nohup-detached and died with the reboot).

## Repair performed

1. **Mac tunnel → LaunchAgent** `~/Library/LaunchAgents/com.pi.webbridge.tunnel.plist`
   - `ssh -N -R 127.0.0.1:7788:127.0.0.1:7788 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o BatchMode=yes root@47.114.61.92`, RunAtLoad+KeepAlive.
   - Loaded via `launchctl bootstrap gui/$(id -u)`; no keychain/passphrase issue (BatchMode connects cleanly).
   - KeepAlive test-kill verified: killed pid 40143 → launchd respawned 40172, server-side forward re-established.
2. **Server TCP relay → systemd** `/etc/systemd/system/pi-bridge-relay.service` (enabled, active)
   - `socat TCP-LISTEN:7788,bind=172.17.0.1,reuseaddr,fork TCP:127.0.0.1:7788`, Restart=always, RestartSec=3.
   - NOTE: this endpoint is a diagnostic/debug door only — see discovery below.
3. **Server unix-socket relay → systemd** `/etc/systemd/system/pi-bridge-relay-unix.service` (enabled, active) — *beyond the directed two units, flagged deviation*
   - `socat UNIX-LISTEN:/root/interview-practice-platform/pi-docs/bridge.sock,fork,unlink-early,mode=0666 TCP:127.0.0.1:7788`, Restart=always, RestartSec=3.
   - **Discovery:** nginx's actual `location /pi-bridge/` upstream is the **unix socket** `unix:/var/www/pi-docs/bridge.sock` (mounted from host `/root/interview-practice-platform/pi-docs/bridge.sock`), NOT 172.17.0.1:7788 — the incoming diagnosis conflated this with the docker-bridge-gateway pattern. Confirmed via nginx default.conf lines 56–72 and `pi-web-bridge` SKILL.md (original design: `ssh -R ...bridge.sock:127.0.0.1:7788` + keepalive chmod 666). The stale Nov 29 socket had no listener. Restored the documented piece as a systemd unit instead of the sshd-socket design so perms (mode=0666) are handled at bind time without the old chmod loop; nginx itself unchanged.

## Chain (working state)

```
browser → nginx container (auth_basic, Host pinned 127.0.0.1:7788)
  → host /root/interview-practice-platform/pi-docs/bridge.sock  (pi-bridge-relay-unix.service)
  → sshd reverse tunnel 127.0.0.1:7788  (Mac LaunchAgent com.pi.webbridge.tunnel)
  → Mac bridge 127.0.0.1:7788 → 200 JSON
```

## Verification gates

| gate | result |
|---|---|
| (a) server → `172.17.0.1:7788/state` | 403 `{"ok":false,"error":"forbidden host"}` with default Host (bridge anti-DNS-rebinding guard, by design); **200 + bridge JSON** with `Host: 127.0.0.1:7788` → transport PASS |
| (b) server → nginx `/pi-bridge/state` | **401** — `auth_basic "pi web bridge"` + `/etc/nginx/.htpasswd` (nginx default.conf:70-71). Post-auth path verified equivalent: `curl --unix-socket bridge.sock -H "Host: 127.0.0.1:7788" .../state` → 200. Credential not supplied; not guessed per brief |
| (c) Mac → `http://47.114.61.92/pi-bridge/state` | **401** — same auth wall |

**Open item for the user:** if gate (b)/(c) must show 200, provide the current pi basic-auth credential (may have rotated); the chain behind it is verified working.
