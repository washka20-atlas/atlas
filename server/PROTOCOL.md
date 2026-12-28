# Atlas relay protocol v1

The relay orders and stores encrypted events for a project shared by an owner and one other device. Each Mac encrypts and signs outgoing events and verifies incoming events before applying them. The relay sees routing identifiers, roles, sequence numbers and packet sizes. It cannot verify the encrypted content, approve a design or authorize a command on a Mac.

Verify the four words on both devices through an independent channel before accepting a request. Registering a public key with the relay does not prove who owns that key.

## Run the service

Build from `server/` using Go 1.26.0 or later.

```sh
CGO_ENABLED=0 go build -mod=readonly -o atlas-sync ./cmd/atlas-sync
```

For deployed installations, see the [Linux guide](../docs/linux.md). A local test can use an empty private directory and a loopback listener.

```sh
export ATLAS_DATA_DIR="$(mktemp -d)"
export ATLAS_LISTEN=127.0.0.1:8417
export ATLAS_PUBLIC_URL=http://127.0.0.1:8417
./atlas-sync serve
```

| Setting | Meaning |
|---|---|
| `ATLAS_PUBLIC_URL` | External HTTPS origin with no credentials, path, query or fragment. For a local test, use an HTTP loopback origin and bind only to loopback. |
| `ATLAS_LISTEN` | Listener address and port. Defaults to `127.0.0.1:8417`. Without built-in TLS, keep the listener on loopback or behind a trusted reverse proxy on a private network. Preserve the external `Host` and `Authorization` headers and support WebSocket upgrades. |
| `ATLAS_DATA_DIR` | Private directory with mode `0700`, default `/var/lib/atlas-sync/data`. The journal and access records are in `atlas.db`. Keep `control.sock` out of backups. |
| `ATLAS_TLS_CERT` and `ATLAS_TLS_KEY` | PEM certificate and private key paths. Set both to enable HTTPS on the listener. Direct connections verify the certificate fingerprint on the client before sending credentials. |
| `ATLAS_MAX_BYTES` | Admission threshold for new events across all projects, default 4 GiB. The relay compares the logical database size plus the incoming Base64 string to this limit. Indexes, page allocation and administrative writes can use additional space. Leave free disk space for recovery and revocation. |
| `ATLAS_WATCH_STDIN` | The desktop app sets this to `1` in direct mode. Closing the parent process's pipe stops the listener, including after an app crash. Leave it unset for a persistent service. |

While the service is running, execute `atlas-sync pair` locally as the service account, using the same data directory. It prints a single JSON object with `url`, `code` and `expires` in Unix seconds. Send the code privately to the owner. It contains 32 random bytes encoded as lowercase hex, expires after ten minutes and becomes invalid on restart or reissue. The public API accepts a code but cannot issue one. After the owner registers, the local command refuses to issue more codes.

`atlas-sync healthcheck` checks the local `GET /health` endpoint and expects `{"ok":true}`. This endpoint checks database access and schema. It does not test external DNS or a reverse proxy.

Stop the service before copying `atlas.db`. Use `atlas-sync empty` on a stopped destination to check whether it can be replaced. After restoring a backup, run `atlas-sync recover` before opening network access. It checks database integrity, preserves the owner and journal, removes other credentials, cancels invitations, pending requests and leases, and advances every project epoch. Recovery cannot recreate events written after the backup.

## HTTP requests

Send `POST /v1/{action}` with one flat JSON object, `Content-Type: application/json` and `Authorization: Bearer <secret>`. The client generates a 32-byte random secret per device and service origin, encoded as 64 lowercase hexadecimal digits. The service stores only its hash. Never put the secret in a URL or forward it after a redirect. Requests with a browser `Origin` header or a different `Host` are rejected.

Device IDs are Ed25519 public keys in 64 lowercase hexadecimal digits. This includes `device`, `owner`, `member` and `pending`, except for the boolean `owner` in the `me` response. Use 32 lowercase hexadecimal digits for `project`, `invite`, `op`, `target` and `lease`. Generate a fresh 16-byte random invitation secret for every link. Use opaque identifiers. Keep names, paths, encryption keys and third-party credentials out of relay metadata.

A successful request returns HTTP 200 and `{"ok":true}` unless the table specifies other fields. All fields are required unless marked optional. Positions and epochs are integers. The owner administers the project, editors can write events, and viewers can read and send presence.

| Action | Request fields | Result or behavior |
|---|---|---|
| `pair` | code, device | Register the owner. A retry with the same device and bearer secret succeeds if the first response was lost. |
| `me` | `{}` | Returns `{device,owner}` with a boolean owner flag. Project access is checked separately. |
| `create` | project | The owner creates a project at epoch 1. Repeating the request preserves its journal. |
| `invite` | project, invite, role | The owner invites one `editor` or `viewer` for 15 minutes. A fresh invitation replaces the previous link and pending request. Revoke an active member first. |
| `join` | project, invite, device | Reserve the invitation for one device. Returns `{owner,role}`. The request expires with the invitation. The pending device can check its status. |
| `status` | project | A pending caller receives `{owner,role:"pending"}`. Active participants receive `{owner,role,epoch,member,member_role,pending,pending_role,start,latest}`. Missing device IDs and roles are empty strings. |
| `accept` | project, device | The owner accepts the specific pending device after verification. The first new event must come from the owner. The client sends an encrypted snapshot. |
| `reject` | project | The owner cancels the invitation and any pending request. |
| `revoke` | project, device | The owner removes the member, closes its streams, clears leases and increments the epoch. Stop using the old sharing keys. Revocation cannot erase copies already received. |
| `push` | project, epoch, op, body, optional target and lease together | Owner or editor. Returns `{seq}` after commit. A retry by the same device with the same operation ID and body returns the original sequence number, even after the lease expires. Reusing the ID for different data fails. |
| `pull` | project, after | Returns `{events:[{seq,device,epoch,op,body}],latest}` in ascending order after `max(after,start)`. The owner's `start` is zero. A member's `start` is the last sequence number before acceptance. |
| `lock` | project, target, lease, epoch | Owner or editor. Reserve a target for 90 seconds. The same device can renew its reservation using the same lease ID. |
| `unlock` | project, target, lease, epoch | Release a matching, unexpired lease. A new `push` that names a target must include its current lease. |
| `presence` | project, epoch, body | Any active participant. Send an ephemeral packet to the other device without writing to the journal. |

## Delivery and reconnection

Encode `body` as standard padded Base64 with no line breaks. The encoded string can be up to 4 MiB for `push` and 4 KiB for `presence`. A control request is limited to 8 KiB. A push request can use an additional 4 MiB. The [desktop transport](../macOS/transport.py) signs the ciphertext together with the project, epoch, sender, recipient and operation ID. It splits large changes into individually authenticated packets and verifies the assembled object before use. The relay treats each body as opaque.

A pull page contains up to 128 events or about 512 KiB of serialized events. The first event always fits by itself. Start at the authorized position, persist the last applied sequence number and request more pages while it is below `latest`. If a restored relay reports a lower position, keep local changes and reconcile the histories before resuming uploads.

### Докачка зашифрованного пакета

Клиент может добавить к обычному `POST /v1/pull` заголовок `X-Atlas-Record: 1`. Поля JSON остаются прежними. Если первая доступная запись имеет `seq = after + 1`, относится к текущей эпохе и её поле `body` длиннее 512 КиБ, служба возвращает HTTP 200 с типом `application/octet-stream`. Тело ответа содержит только байты строки Base64 без кавычек. Служба передаёт один заголовок со значениями через пробел.

```text
X-Atlas-Record: 1 <epoch> <seq> <op> <device> <total> <sha256> <offset> <latest>
```

`total` задаёт размер всей строки в байтах до 4 МиБ включительно. `sha256` содержит 64 строчные шестнадцатеричные цифры хеша той же строки. В первом ответе `offset` равен нулю. Значение `Content-Length` равно `total - offset`. При обрыве клиент повторяет запрос с прежним `after`, подставляет длину сохранённого префикса в `offset` и опускает `latest`.

```text
X-Atlas-Record: 1 <epoch> <seq> <op> <device> <total> <sha256> <offset>
```

Для каждого запроса служба заново проверяет доступ и границу `start`. Продолжение допустимо только при совпадении записи и `0 < offset < total`. При несовпадении служба возвращает 409, при неверном смещении 400. В ответе `latest` может вырасти. Клиент проверяет поля, длину, хеш и исходную подпись пакета до изменения курсора.

Без заголовка в запросе служба возвращает обычную страницу JSON. Такой же ответ приходит от старой службы и для небольших пакетов. Клиент обрабатывает его целиком и удаляет сохранённый префикс.

### WebSocket

Open `GET /v1/stream?project=<id>` as a WebSocket with the same bearer header. Subscribe before pulling history, handle duplicates and respond to ping frames. The server sends text frames. Clients use HTTP for writes.

| Frame | Meaning |
|---|---|
| `{type:"changed"}` | Refresh status and pull the journal. This covers membership changes and large events. |
| `{type:"event",seq,device,epoch,op,body}` | A committed event whose stored representation fits within 24 KiB. Verify it exactly as a pulled event. |
| `{type:"presence",device,body}` | Ephemeral presence from the other device. The relay does not replay these frames. |

A disconnected or slow client must recover from `status` and `pull`. Do the same when a sequence number is missing. A queue can hold 16 frames. The relay can drop presence under pressure and disconnect slow consumers of durable events.

## Limits and failures

The owner and all other registered devices have separate request budgets of 120 requests per second each, shared across projects. Unregistered devices share 10 requests per second. Bursts can consume up to two seconds of budget. Forwarded IP headers do not change these limits. The instance accepts up to four concurrent journal transfers, 16 other POST requests, 128 streams overall and four streams per device per project. A project can have up to 256 active leases.

API errors include `error` and a user-facing `message`. Branch on the code. Keep the local outbox on network failure, back off on 429 and 503, and recheck identity, access and epoch when they change. At the storage limit you can still read events, retry acknowledged writes and revoke access. Check free disk space before raising the limit and restarting.

| HTTP | Error codes |
|---|---|
| 400 | `invalid_request` |
| 401 | `unauthorized` |
| 403 | `forbidden`, `invalid_code` |
| 404, 405 | `not_found`, `method_not_allowed` |
| 409 | `conflict`, `epoch`, `lease`, `snapshot_pending` |
| 413, 415, 421 | `too_large`, `unsupported_media_type`, `wrong_host` |
| 429, 503 | `rate_limited`, `unavailable` |
| 507 | `storage_full` |
