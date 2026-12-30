# How fast does a change arrive?

On one Apple silicon Mac, two isolated Atlas clients recorded a short message in the receiving database in **15.3–16.0 ms** at the median across three routes. The message reached the visible chat area after two browser frames in **44.1–45.9 ms**. Updating a 1 MiB HTML file took **122.6–127.7 ms** to reach the receiving database.

All traffic stayed on loopback. These measurements isolate application overhead. They do not predict the delay between countries. A remote route adds network latency, bandwidth constraints, congestion and sometimes a relay hop.

## Reproducible sample

Measured on 26 December 2026 using [the application source](https://github.com/washka20-atlas/atlas/commit/c1b6a9ae5dc47d41f9090410b417f867fef84a4d), Darwin arm64 and Chromium `159.0.8154.113`. The [full aggregate](measurements.json) records the source fingerprint and results in both directions. The input snapshot did not change during the run.

Values below show **median / p95 in milliseconds**, measured cumulatively from the start of each operation. Each mode used 40 short messages and 20 file updates. The file test ran separately, with the browser closed.

| Route | Local write | Delivery acknowledged | Peer write | Peer DOM | Peer visible | 1 MiB at peer |
|---|---:|---:|---:|---:|---:|---:|
| Personal canvas | 3.1 / 4.4 | — | — | — | — | — |
| Separate relay | 4.3 / 5.5 | 13.8 / 16.0 | 15.3 / 17.1 | 22.4 / 26.6 | 45.9 / 47.4 | 122.6 / 127.4 |
| Direct TLS | 3.9 / 5.4 | 13.8 / 17.6 | 15.9 / 18.0 | 22.4 / 28.4 | 44.5 / 47.1 | 123.6 / 139.3 |
| iroh on loopback | 4.2 / 6.3 | 13.7 / 17.2 | 16.0 / 17.4 | 23.2 / 25.8 | 44.1 / 47.2 | 127.7 / 134.1 |

The separate relay used loopback HTTP and WebSocket. The direct path used pinned TLS and WebSocket. The internet trial used the production helper in its loopback-only test configuration with QUIC and pinned TLS. No public nodes or paid model endpoints were involved.

The sender also went offline with a queued message and restarted once per shared route. On reconnection both databases contained exactly one copy. These single restart checks test recovery. They provide too few samples for a reliable estimate of reconnection time.

## Interpret the numbers

- **Local write** and **peer write** are first observations from read-only database probes. The probes add sampling error.
- **Delivery acknowledged** means the local outbox emptied after the write. It does not imply that another person has read the message.
- **Peer DOM** measures the first observed appearance of the matching text in the other window.
- **Peer visible** also waits for two animation frames and checks that the message is in the viewport. It includes automation overhead. Differences of a few milliseconds between routes fall within the uncertainty of the display and polling method.
- **File time** includes request serialization and storage. The test verifies the exact content outside the timed interval.

To repeat the experiment, follow [Measure delivery](development.md#measure-delivery). For a real comparison, run the same sample project on both Macs, measure traffic in both directions, and record the time to acknowledge storage separately from the time to appear on screen. Repeat after reconnecting and after one Mac sleeps.
