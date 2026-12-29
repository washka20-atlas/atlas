//! Local diagnostics. Never serialize iroh reports, addresses, or identities.
use super::{config, relay};
use futures_util::StreamExt;
use iroh::{
    Endpoint, RelayMap, RelayMode, Watcher,
    defaults::prod,
    endpoint::{Connection, NetReportConfig, PathId, PortmapperConfig, presets},
    unstable_net_report::{NetReport, Probe},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeMap,
    io::{self, Write},
    time::{Duration, Instant},
};
use tokio::{sync::watch, task::JoinSet, time::timeout};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    test: bool,
}

#[derive(Serialize)]
struct Summary {
    udp4: bool,
    udp6: bool,
    mapping: &'static str,
    public4: bool,
    public6: bool,
    relays: BTreeMap<&'static str, u64>,
}

fn ms(value: Duration) -> u64 {
    value.as_micros().div_ceil(1000) as u64
}

impl Summary {
    fn new(report: &NetReport) -> Self {
        let mut summary = Self {
            udp4: false,
            udp6: false,
            public4: false,
            public6: false,
            mapping: match report.mapping_varies_by_dest() {
                Some(false) => "stable",
                Some(true) => "varies",
                None => "unknown",
            },
            relays: BTreeMap::new(),
        };
        summary.include(report);
        summary
    }
    fn include(&mut self, report: &NetReport) {
        for (kind, url, latency) in report.relay_latency.iter() {
            if matches!(kind, Probe::QadIpv4 | Probe::QadIpv6)
                && let Some(code) = relay::region(url)
            {
                self.relays
                    .entry(code)
                    .and_modify(|v| *v = (*v).min(ms(latency)))
                    .or_insert(ms(latency));
            }
        }
        self.udp4 |= report.udp_v4;
        self.udp6 |= report.udp_v6;
        self.public4 |= report.global_v4.is_some();
        self.public6 |= report.global_v6.is_some();
    }
}

async fn probe(relays: RelayMap) -> Option<NetReport> {
    let node = Endpoint::builder(presets::Minimal)
        .clear_address_lookup()
        .relay_mode(RelayMode::Custom(relays))
        .portmapper_config(PortmapperConfig::Disabled)
        // QAD only. Do not mix captive-portal checks or HTTPS with UDP timings.
        .net_report_config(NetReportConfig::minimal())
        .bind()
        .await
        .ok()?;
    let result = timeout(Duration::from_secs(6), node.net_report().initialized())
        .await
        .ok();
    node.close().await;
    result
}

async fn diagnose() -> Option<Summary> {
    let report = probe(prod::default_relay_map()).await?;
    let mut result = Summary::new(&report);
    // iroh may stop after three responses. Probe missing regions separately,
    // but infer the NAT mapping only from the first shared socket.
    let mut missing = JoinSet::new();
    for (code, config) in relay::REGIONS {
        if !result.relays.contains_key(code) {
            missing.spawn(probe(RelayMap::from_iter([config()])));
        }
    }
    while let Some(answer) = missing.join_next().await {
        if let Ok(Some(report)) = answer {
            result.include(&report)
        }
    }
    Some(result)
}

pub async fn check() -> io::Result<()> {
    let options: Check = config(1024).ok_or(io::ErrorKind::InvalidInput)?;
    let result = if options.test {
        Summary::new(&NetReport::default())
    } else {
        timeout(Duration::from_secs(14), diagnose())
            .await
            .ok()
            .flatten()
            .ok_or(io::ErrorKind::TimedOut)?
    };
    writeln!(io::stdout().lock(), "{}", json!(result))
}

struct Sample {
    id: PathId,
    route: &'static str,
    rtt_ms: u64,
    rx: u64,
    tx: u64,
    time: Instant,
}

fn sample(conn: &Connection) -> Option<Sample> {
    let paths = conn.paths();
    let path = paths.iter().find(|p| p.is_selected())?;
    let route = if path.is_ip() {
        "direct"
    } else if path.is_relay() {
        "relay"
    } else {
        return None;
    };
    let stats = path.stats();
    Some(Sample {
        id: path.id(),
        route,
        rtt_ms: ms(stats.rtt),
        rx: stats.udp_rx.bytes,
        tx: stats.udp_tx.bytes,
        time: Instant::now(),
    })
}

pub fn selected(conn: &Connection) -> (&'static str, Option<u64>) {
    sample(conn).map_or(("unknown", None), |s| (s.route, Some(s.rtt_ms)))
}

#[derive(Default)]
struct Rate {
    rx_bps: u64,
    tx_bps: u64,
}

fn rate(previous: Option<&Sample>, current: Option<&Sample>) -> Rate {
    let (Some(a), Some(b)) = (previous, current) else {
        return Rate::default();
    };
    let elapsed = b.time.saturating_duration_since(a.time).as_secs_f64();
    if a.id != b.id || elapsed == 0.0 {
        return Rate::default();
    }
    Rate {
        rx_bps: (b.rx.saturating_sub(a.rx) as f64 / elapsed) as u64,
        tx_bps: (b.tx.saturating_sub(a.tx) as f64 / elapsed) as u64,
    }
}

fn publish(previous: Option<&Sample>, current: Option<&Sample>) -> io::Result<()> {
    let rate = rate(previous, current);
    let status = json!({"path":{
        "route":current.map_or("unknown",|s|s.route),
        "rtt_ms":current.map(|s|s.rtt_ms),
        "rx_bps":rate.rx_bps,"tx_bps":rate.tx_bps,
    }});
    writeln!(io::stdout().lock(), "{status}")
}

async fn observe(conn: Connection) -> io::Result<()> {
    let mut changes = conn.paths_stream();
    let mut previous: Option<Sample> = None;
    let period = Duration::from_secs(2);
    let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let changed = tokio::select! {
            value = changes.next() => if value.is_some() { true } else { break },
            _ = timer.tick() => false,
            _ = conn.closed() => break,
        };
        let current = sample(&conn);
        if changed && previous.as_ref().map(|s| s.id) == current.as_ref().map(|s| s.id) {
            continue;
        }
        publish(previous.as_ref(), current.as_ref())?;
        previous = current;
    }
    publish(None, None)
}

// One monitor per guest, not per TCP stream. Switching the watched connection
// cancels the previous observer so stale counters cannot overwrite a reconnect.
pub async fn monitor(mut sessions: watch::Receiver<Option<Connection>>) -> io::Result<()> {
    sessions
        .changed()
        .await
        .map_err(|_| io::ErrorKind::BrokenPipe)?;
    loop {
        let Some(conn) = sessions.borrow_and_update().clone() else {
            return Ok(());
        };
        tokio::select! {
            changed = sessions.changed() => if changed.is_err() { return Ok(()) },
            result = observe(conn) => {
                result?;
                if sessions.changed().await.is_err(){return Ok(())}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rates_are_bytes_per_second_and_never_cross_paths() {
        let start = Sample {
            id: PathId::ZERO,
            route: "relay",
            rtt_ms: 42,
            rx: 10,
            tx: 20,
            time: Instant::now(),
        };
        let mut next = Sample {
            rx: 5010,
            tx: 8020,
            time: start.time + Duration::from_secs(2),
            ..start
        };
        let r = rate(Some(&start), Some(&next));
        assert_eq!((r.rx_bps, r.tx_bps), (2500, 4000));
        next.id = PathId::MAX;
        next.route = "direct";
        let r = rate(Some(&start), Some(&next));
        assert_eq!((r.rx_bps, r.tx_bps), (0, 0));
    }

    #[test]
    fn only_qad_regions_and_mapping_flags_are_exported() {
        let mut report = NetReport::default();
        report.udp_v4 = true;
        report.global_v4 = Some("192.0.2.1:1234".parse().unwrap());
        report.mapping_varies_by_dest_ipv4 = Some(false);
        let relay = prod::default_eu_relay().url;
        let mut fixture = json!(report.relay_latency);
        fixture["ipv4"][relay.as_str()] = json!(Duration::from_millis(32));
        fixture["ipv4"]["https://other.invalid./"] = json!(Duration::from_millis(9));
        fixture["ipv6"][relay.as_str()] = json!(Duration::from_millis(48));
        fixture["https"][relay.as_str()] = json!(Duration::from_millis(1));
        report.relay_latency = serde_json::from_value(fixture).unwrap();
        let summary = Summary::new(&report);
        assert_eq!(
            json!(summary),
            json!({"udp4":true,"udp6":false,"public4":true,"public6":false,
          "mapping":"stable","relays":{"eu":32}})
        );
        report.mapping_varies_by_dest_ipv4 = Some(true);
        assert_eq!(Summary::new(&report).mapping, "varies");
    }
}
