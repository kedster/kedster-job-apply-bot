# Nikki proxy workflow

The user reports Tinyproxy is installed on Nikki (Garage Pi), starts at boot, listens on the Pi's `127.0.0.1:8888`, and returned HTTP 200 in a live HTTPS test. This is user-supplied Pi evidence; the workstation-to-Pi tunnel must be verified separately.

## Open the authenticated tunnel

Verify Nikki's current DHCP address before connecting. On Spaceship, the existing `pi-wifi` SSH alias selects the enrolled `id_ed25519_kedster` key, the `raspberry-pi` host-key alias and the private KedsterRecovery known-hosts file. Keep those host-identity settings. Lil Wayne's separately enrolled connection uses `skeddy` and host-key alias `raspberrypi.local`; do not copy its private key or assume its pin-store settings apply on Spaceship.

Resolve `raspberrypi.local`, confirm the current address, and let strict SSH host checking verify the existing pin before authentication. Replace `VERIFIED_CURRENT_IP` and `ENROLLED_NIKKI_USER` below with the confirmed address and the account that authorizes Spaceship's public key. `HostName` overrides a stale DHCP address while the existing alias retains Spaceship's enrolled identity settings.

```powershell
Resolve-DnsName raspberrypi.local -Type A
ssh.exe -N -T -l ENROLLED_NIKKI_USER -o HostName=VERIFIED_CURRENT_IP -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:18888:127.0.0.1:8888 pi-wifi
```

Keep that process running while the route is needed. It forwards Windows `127.0.0.1:18888` through authenticated SSH to Nikki's `127.0.0.1:8888`. The proxy URL on this workstation is **`http://127.0.0.1:18888`**, including for HTTPS destinations through CONNECT.

Keep this forward and the local app on the private route. Do not publish this proxy through a public Funnel endpoint or change the listener to all interfaces.

## Verify from this workstation

In another PowerShell session:

```powershell
curl.exe --fail --show-error --silent --max-time 15 --proxy http://127.0.0.1:18888 --output NUL --write-out "HTTP %{http_code}\n" https://example.com/
```

Expect an HTTP success response. A listening local port alone does not prove the remote Tinyproxy listener or HTTPS forwarding works. If the tunnel exits, inspect its SSH error before configuring the app. Keep normal certificate verification enabled. Stop this tunnel with Ctrl+C in its own terminal when finished; leave unrelated SSH connections running.

## Configure Funnel discovery

After the end-to-end test succeeds, add the route to the existing `JOB_DISCOVERY_PROXIES` list in the private `.env`, preserving any other approved routes:

```dotenv
JOB_DISCOVERY_PROXIES=http://127.0.0.1:18888
```

Restart only the idle Funnel app through its normal guarded method. This setting provides a fallback for public HTTPS posting connection failures. Existing sign-in, access-denied and rate-limit outcomes keep their review/cooldown behavior. The configured list supports up to three routes; the existing runtime checks the Node proxy-agent version requirement.

## Configure dedicated Chrome separately

For an explicit manual launch:

```powershell
npm run chrome -- -ProxyServer http://127.0.0.1:18888
```

For Chrome automatically opened by the running workstation server, set `JOB_APPLY_CHROME_PROXY=http://127.0.0.1:18888` in the private `.env` and restart the app. That server passes the environment to its Chrome launcher. A plain `npm run chrome` command does not read `.env` itself; use the explicit flag above or set the variable in that PowerShell session.

An existing Chrome process keeps its launch-time proxy. Resolve any active application handoff before closing its dedicated window to apply a change. The personal Chrome profile is separate. Discovery fallback and Chrome proxy routing are independent controls; configure each intentionally.

## Reusable evidence record

- SSH target confirmed as Nikki:
- Tunnel process / owner / local port:
- HTTPS test from workstation / time / status:
- Discovery routes preserved and effective:
- Dedicated Chrome route selected or left direct:
- App health / deployed build after configuration:
- Active application tabs preserved:
- Tunnel stopped when no longer needed / remaining owner:

Never put SSH passwords, private keys or mailbox credentials in this record. The tunnel does not configure Gmail OAuth or employer accounts; those continue through the [signup/mail workflow](signup-mail-acceptance.md).

## Workstation inspection - December 9, 2026

The existing route parser accepted `http://127.0.0.1:18888/` on Node `v24.15.0`. The existing discovery fallback/restriction regression passed (1 test, no browser). Fresh DNS resolved the user-supplied Wi-Fi address, and strict SSH matched the enrolled Pi ED25519 pin. Spaceship's expected public key was offered but rejected for both the user-supplied `skeddy` account and the configured default `spaceship` account. Account authorization/enrollment remains blocked; no other account names were guessed. A private handoff with the public key is saved under ignored `data/nikki-ssh-enrollment-handoff.md`.

No listener was present on local port 18888. Both private app proxy settings remain unset until account authorization and the end-to-end tunnel are verified. Live Funnel is listening only on `127.0.0.1:3002`. No Pi configuration or browser process was changed. This documentation update requires no app restart.
