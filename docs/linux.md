# Atlas on Linux

An administrator installs the sync service once. The owner pairs a Mac, then invites someone to a particular project. Participants do not need Linux accounts, SSH access, or Docker. The server stores encrypted packets and the metadata needed to deliver them and control access. The interface, access to plaintext, and model connections stay on the Mac.

## Quick start

1. Point DNS at the server or its reverse proxy. Check the ports in section 1.
2. Install the system packages in section 2. For a native installation, section 2.1 is enough.
3. Verify and unpack the release, then run `make doctor` from the extracted directory.
4. Choose one `make install` command in section 3 or 4.
5. Check `make status` and the public HTTPS response. Run `make pair` in a private server console. Enter the address and one-time code on the owner’s Mac.

If installation fails, use `make logs` and the troubleshooting table before attempting a reinstall.

| Environment | Recommended command options | Components |
|---|---|---|
| Fresh server | `MODE=docker` | Docker Engine, Compose plugin, separate service and Caddy containers |
| Server without Docker | `MODE=native` | Standalone service binary and bundled Caddy, both managed by systemd |
| Existing HTTPS proxy | Add `PROXY=external` to either mode | The existing proxy manages HTTPS. No second Caddy instance starts |

### Platform coverage

All ten Linux installation jobs passed in [GitHub Actions run 51958756939](https://github.com/washka20-atlas/atlas/actions/runs/51958756939) at [revision 0f38466](https://github.com/washka20-atlas/atlas/commit/0f384662791adced1f4f3ecd86e3a75106b0616a). Each job used a clean runner with the required packages already available.

| Distribution | Architecture | Docker + Caddy | Docker + external | Native + Caddy | Native + external |
|---|---|---|---|---|---|
| [Ubuntu 22.04 LTS](https://docs.docker.com/engine/install/ubuntu/) | amd64 | Untested | Untested | Passed | Untested |
| Ubuntu 24.04 LTS | amd64 | Passed | Passed | Passed | Passed |
| Ubuntu 24.04 LTS | arm64 | Passed | Passed | Passed | Passed |
| Ubuntu 26.04 LTS | amd64 | Untested | Passed | Untested | Untested |
| [Debian 12 and 13](https://docs.docker.com/engine/install/debian/) | Both | Untested | Untested | Untested | Untested |
| [RHEL 9 and 10](https://docs.docker.com/engine/install/rhel/) | Both | Untested | Untested | Untested | Untested |
| [Fedora Server 44 and 45](https://docs.docker.com/engine/install/fedora/) | Both | Untested | Untested | Untested | Untested |

Use the amd64 archive for x86_64 or the arm64 archive for aarch64. Ubuntu 22.04 and 26.04 on arm64 remain untested. Use the package repository for your exact distribution.

The jobs covered installation, pairing, restart, backup, update, rollback, and recovery. Caddy used a local certificate. In external proxy mode, the checks connected directly to the loopback upstream. Public DNS, public certificate issuance, a production reverse proxy, and physical Macs require separate verification.

## 1. Prepare the host and domain

Use an administrator account with SSH and sudo access. These instructions assume a Linux host with systemd. Replace `atlas.example.org` with your own DNS name throughout. Check the OS, processor, disk space, clock, and listening ports.

```sh
cat /etc/os-release
uname -m
df -h /
timedatectl status
sudo ss -ltnp '( sport = :80 or sport = :443 or sport = :8417 )'
```

1. Create an A record for the server or proxy’s public IPv4 address. Add an AAAA record only if IPv6 works. Check both records from a Mac with `dig +short A atlas.example.org` and `dig +short AAAA atlas.example.org`. Keep DNS current if the server address changes. When using NAT, forward HTTP and HTTPS to the proxy. The Mac’s own address can change independently.
2. If TCP ports 80 and 443 are available, use the bundled Caddy. Allow inbound connections to those ports in the host and provider firewalls. Restrict SSH to trusted networks. Caddy requires outbound access to a certificate authority and persistent writable storage. See [automatic HTTPS](https://caddyserver.com/docs/automatic-https).
3. If either port is in use, identify the listener. For a working reverse proxy, follow section 4. For a different service, use a separate host or plan a coordinated migration. The installer will not stop unrelated services.
4. Keep 8417 closed to external IPv4 and IPv6 connections. Check for conflicts before using native mode or an external proxy. With bundled Caddy in Compose, the service port stays inside the container network.

**Local test only.** A hostname ending in `.localhost`, such as `atlas.localhost`, restricts the bundled proxy to `127.0.0.1` on TCP ports 80 and 443 in both modes. A service on `127.0.0.2` can use those port numbers independently. A listener on the required address still blocks installation. Other Macs cannot connect to this local test address. Use a routable domain for a shared service.

On Ubuntu with **UFW already enabled**, check the rules, including the actual SSH port. Apply these rules on the machine accepting public web traffic. See the [Ubuntu firewall guide](https://ubuntu.com/server/docs/how-to/security/firewalls/).

```sh
sudo ufw status verbose
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
```

If UFW is off, verify SSH access before enabling it. For SSH on TCP 22, first run `sudo ufw allow 22/tcp`. Adjust the port to match your setup. Keep your SSH connection open and the provider console available. Review every required rule before `sudo ufw enable`. Confirm that a second SSH session can connect.

**Docker can route published ports around UFW.** Publish only 80 and 443 on the bundled Caddy container. For a proxy on the same host, use only `127.0.0.1:8417` on Docker Engine 28 or later. Older Docker releases may expose loopback ports to neighboring hosts on the same network segment. See [Docker and UFW](https://docs.docker.com/engine/network/packet-filtering-firewalls/) and [port publishing](https://docs.docker.com/engine/network/port-publishing/).

## 2. Install prerequisites

### 2.1. Common packages

On Ubuntu 24.04 LTS, the other Ubuntu versions listed above, or Debian, run

```sh
sudo apt update
sudo apt install make ca-certificates curl python3 gnupg util-linux passwd iproute2
make --version
systemctl --version
```

On RHEL or Fedora, run

```sh
sudo dnf install make ca-certificates curl python3 gnupg2 util-linux shadow-utils iproute
make --version
systemctl --version
```

Check that the output identifies GNU Make. The installer uses Python 3.9 or later and its standard library. GnuPG encrypts backups. For native mode, skip to section 3.

### 2.2. Docker on Ubuntu 24.04 LTS and Debian

Use local, rootful Docker Engine 28+ without UID remapping and the Compose plugin 2.20+. If both are already installed, go to section 2.4.

The following commands assume a fresh host. On a working server check the vendor’s list of conflicting packages first. Removing Docker, Podman, or containerd can disrupt existing workloads. Plan a migration or choose native mode.

Verify `ID=ubuntu` or `ID=debian` in `/etc/os-release`. Ubuntu 24.04 uses `noble`. If Docker keys or package sources are already present, review them before modifying anything.

```sh
. /etc/os-release
printf '%s %s\n' "$ID" "$VERSION_CODENAME"
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/$ID
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

Stop on any key retrieval or package signature error. Continue with section 2.4.

### 2.3. Docker on RHEL and Fedora

Select **one** repository. On a fresh RHEL server with system repositories enabled, run

```sh
sudo dnf install dnf-plugins-core
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
```

For Fedora using DNF5, run

```sh
sudo dnf config-manager addrepo --from-repofile https://download.docker.com/linux/fedora/docker-ce.repo
```

Install Docker on the selected platform. Before confirming a key import, compare the fingerprint with the official installation page linked above.

```sh
sudo dnf install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

### 2.4. Start and check Docker

On a fresh server enable startup at boot. If the Docker daemon is already managed, only run the last two commands.

```sh
sudo systemctl enable --now docker
sudo docker version
sudo docker compose version
```

Verify the client, server, and [Compose plugin](https://docs.docker.com/reference/cli/docker/compose/version/) versions. Project members do not need Docker permissions.

## 3. Install Atlas

### Obtain a trusted release

Verify the archive before running anything from it, including `make help`. A Makefile can execute code as your user, and the installer requests sudo for administrative operations.

**Build from source.** On a trusted build machine, check out a verified revision. Install the Go version specified in `server/go.mod`, Python 3.9+, GNU Make, and curl. Allow access to Go modules and the Caddy release. From the repository root, run

```sh
make linux-release VERSION=0.4.6
```

The `dist/` directory will contain `atlas-linux-amd64.tar.gz`, `atlas-linux-arm64.tar.gz`, and `SHA256SUMS`. Both archives include the server binary, [Caddy 2.11.9](https://github.com/caddyserver/caddy/releases/tag/v2.11.9) verified against a pinned SHA-512 digest, its license, service configuration, and the installer. Go is not required on the target server. Transfer the archive securely and confirm its hash over an independent channel, or sign the manifest.

**Use a published archive.** A checksum file distributed alongside an archive can detect corruption. An attacker who replaces both can still provide matching hashes. If the publisher has a trusted signing key, the publisher can sign the manifest from `dist/` with

```sh
gpg --armor --detach-sign --output SHA256SUMS.asc SHA256SUMS
```

On the server, obtain your archive, `SHA256SUMS`, `SHA256SUMS.asc`, and the publisher’s public key. Save the key as `publisher.asc` and check its full fingerprint.

```sh
keydir=$(mktemp -d)
gpg --homedir "$keydir" --show-keys --with-fingerprint publisher.asc
```

Confirm the entire fingerprint over an independent trusted channel. Stop if it does not match. Put the verified fingerprint without spaces in the `FINGERPRINT` variable. Export that key alone and verify the signature.

```sh
gpg --homedir "$keydir" --import publisher.asc &&
  gpg --homedir "$keydir" --export "${FINGERPRINT:?Set the verified fingerprint}" > atlas-release.gpg &&
  gpgv --keyring "$PWD/atlas-release.gpg" SHA256SUMS.asc SHA256SUMS
```

Stop on any verification error. CI does not generate signing credentials or sign the manifest by default. For unsigned artifacts, use a trusted source build or an independently confirmed digest of the exact archive.

### Extract and check

Use a fresh private directory containing the verified files. For ARM, replace `amd64` with `arm64`.

```sh
umask 077
bundle=atlas-linux-amd64
grep -F "  $bundle.tar.gz" SHA256SUMS | sha256sum --check - &&
  tar --no-same-owner -xzf "$bundle.tar.gz" &&
  cd "$bundle"
```

Confirm that you entered the extracted directory. Run the remaining commands there. Atlas stores releases in `/opt/atlas-sync`, service data in `/var/lib/atlas-sync/data`, and bundled proxy certificates in `/var/lib/atlas-sync/caddy`. Both modes create dedicated system accounts. Existing accounts, units, or directories with these names need review before installation.

```sh
make help
make doctor
```

Review the system, architecture, tool availability, clock, free space, and listening ports. Missing Docker is fine in native mode. Installation checks the selected mode and domain before starting services.

### Install with bundled HTTPS

With TCP 80 and 443 available, choose **one** command. The recommended option uses Compose.

```sh
make install MODE=docker DOMAIN=atlas.example.org
```

For a standalone installation without Docker, use

```sh
make install MODE=native DOMAIN=atlas.example.org
```

If you already operate a reverse proxy, use section 4 instead. Installation records the mode and domain, prepares storage, and configures startup. Repeating the same install keeps the owner and data intact. Changing mode requires a data migration.

Compose uses persistent storage for data and certificates and the [unless-stopped restart policy](https://docs.docker.com/engine/containers/start-containers-automatically/). In native mode the service runs under a dedicated unprivileged user, listens on `127.0.0.1:8417`, and uses [systemd with Restart=on-failure](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html). Caddy runs as a separate unit. Keys and data remain outside the release directory.

## 4. Use an existing proxy

For a reverse proxy running directly on the same Linux host, select one command.

```sh
make install MODE=docker DOMAIN=atlas.example.org PROXY=external
```

```sh
make install MODE=native DOMAIN=atlas.example.org PROXY=external
```

1. Create a separate HTTPS virtual host for your domain and forward requests over HTTP to `127.0.0.1:8417`. Preserve Host and Authorization, support WebSocket upgrades, set the original scheme to HTTPS, and replace untrusted forwarding headers.
2. Disable caching for sync requests and keep secrets out of the logs. Validate the proxy configuration before reloading. Preserve the existing sites.
3. In a separate proxy container, loopback points back to the proxy itself. With Docker Compose, connect that proxy to the private `atlas-sync_atlas` network and use `sync:8417`. Persist this network selection in the proxy configuration. For a proxy on another machine arrange a protected channel. Do not expose port 8417 to the internet.

For [Caddy on the host](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), back up your Caddyfile and add a separate site block.

```caddyfile
atlas.example.org {
    reverse_proxy 127.0.0.1:8417
}
```

If Caddy uses the standard systemd unit and `/etc/caddy/Caddyfile`, validate before reloading. Stop if validation fails.

```sh
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile &&
  sudo systemctl reload caddy
```

## 5. Verify HTTPS and pair the owner

```sh
make status
```

Check the release version, mode, and service status. From another machine check the TLS certificate and wait for an HTTP 200 response. Initial certificate issuance can take time.

```sh
curl -fsS -o /dev/null -w '%{http_code}\n' https://atlas.example.org/health
```

Repeat the port inspection from section 1 and check Docker mappings with `sudo docker ps` where applicable. From outside the server, confirm that port 8417 cannot be reached at any published address.

An administrator runs the next command in a private server console or SSH session.

```sh
make pair
```

1. The first owner code lasts ten minutes. Enter the domain and code in the owner’s Mac app. The public API cannot issue codes. Keep codes out of chats and logs. A new code invalidates the previous one. After the first owner is paired, issuing another owner code is blocked.
2. Create an invitation for one project. It is valid for one device for 15 minutes. The recipient opens the link or pastes it into the invitation dialog and checks the server address. Compare all four words over a separate channel, such as a call to a known number. Confirm only the intended device. If the words differ, reject the request and revoke the invitation.
3. Send a test edit in both directions. Verify that only the invited project is available. Reopening the invitation must not grant access to another device.
4. If a Mac is lost, revoke it on the owner’s Mac. Check that the device receives no new packets and that subsequent updates use new keys. Revocation cannot erase copies the device already received.

Test across different networks and after switching one Mac to a phone hotspot. To verify delayed delivery, disconnect the second Mac, submit an edit from the first, wait for the service acknowledgement, and shut down the first Mac. The second Mac should receive the edit once when it reconnects. A model job assigned to an offline Mac should wait.

## 6. Operations

| Command | Expected result |
|---|---|
| `make status` | Version, configuration, local service health and managed proxy status |
| `make logs` | Recent diagnostics without project contents, invitation codes, or keys |
| `make restart` | The service returns with the same data and owner |
| `make stop` | Sync stops. Configuration, volumes, and keys remain |
| `make start` | Sync resumes and clients can reconnect |

After a scheduled reboot, repeat `make status` and the two-way edit check. Manage external proxies separately.

### Back up, update, and roll back

1. Run `make backup`. Use a unique passphrase of at least 12 characters. The service stops during the encrypted backup and returns to its former state afterward. Save the archive from `/var/lib/atlas-sync/backups/` off the server and keep the passphrase separately. The archive includes the packet and access database, domain, mode, proxy selection, and version. Caddy obtains fresh certificates after a clean restore. Allow enough disk space for the database, a temporary archive, and the encrypted copy. Back up the owner’s recovery material separately. The server has no client decryption keys.
2. Test restoration on an isolated host. Keep the previous verified release. Schedule maintenance and pause client writes during the transition.
3. Verify the next archive and unpack it into a new directory as described in section 3. Run `make update VERSION=…` there with the exact version from `release.json`. Atlas checks the packaged files, version, and storage format. It takes an additional encrypted backup before switching. Enter its passphrase when prompted.
4. If startup fails, the installer attempts to switch back. For problems discovered later, run `make rollback` and provide a passphrase for another backup. Recheck status, logs, and synchronization. If the data format is incompatible, restore a matching backup on an isolated host. Changes made after the snapshot may need to be synchronized again.

### Restore on a clean, isolated instance

1. Keep the new machine inaccessible to clients. Leave production DNS untouched. Install the same version for the same domain. For a private test, choose `PROXY=external` and an isolated test proxy. Do not pair a new owner.
2. Run `make stop`, then `make restore BACKUP=…` with the absolute archive path. Enter the passphrase at the prompt. The installer rejects an active service, a nonempty destination, a wrong passphrase, a damaged backup, or a mismatch in domain, release version, or storage format. It checks the recovered database in a temporary directory before replacing the empty destination. On success the service stays stopped.
3. Run `make start` and `make status`. From the trusted owner device, verify project contents and access. Reinvite only current participants.
4. For a real recovery, stop the old instance, check TLS, then switch clients to the recovered server. Prevent concurrent writes to both instances.

Recovery preserves the owner and the backed-up journal. It removes all other device credentials, clears invitations, pending requests, and leases, and advances the epoch of each project. A member revoked after the backup cannot use the old credentials to reconnect. The archive cannot restore later edits or client decryption keys. See the [relay protocol](https://github.com/washka20-atlas/atlas/blob/main/server/PROTOCOL.md) for recovery details.

### Troubleshooting

| Symptom | First action |
|---|---|
| Installation fails | Review `make doctor`, CPU architecture, and port owners. If package conflicts exist, consider native mode |
| Certificate missing | Check DNS A and AAAA, clock, TCP 80 and 443, Caddy storage permissions, and proxy logs |
| HTTP 502 | Check `make status`, `make logs`, and upstream connectivity from the proxy’s own network |
| Service stops after restart | Check disk space, data permissions, and SELinux denials. Keep SELinux enabled |
| Invitation expired | Issue another project invitation. Owner pairing is independent |
| Port 8417 reachable externally | Restrict inbound traffic at the provider firewall, stop sync, correct port mappings, and repeat the external check |
