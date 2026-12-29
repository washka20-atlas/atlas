use std::{
    io::{self, BufRead, Read, Write},
    net::{Ipv4Addr, SocketAddr},
    num::NonZeroU16,
    process::ExitCode,
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, SecretKey,
    endpoint::{
        Connection, NetReportConfig, PortmapperConfig, QuicTransportConfig, RecvStream, SendStream,
        presets,
    },
};
use serde::{Deserialize, Deserializer, de::Error};
use serde_json::json;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore, oneshot, watch},
    task::JoinSet,
    time::timeout,
};
use zeroize::Zeroizing;

mod blobs;
mod network;
mod relay;

const ALPN: &[u8] = b"atlas/sync-tls/1";
const SETUP: Duration = Duration::from_secs(12);
const MAX_PEERS: usize = 16;
const MAX_STREAMS: usize = 64;
const LOCAL: Ipv4Addr = Ipv4Addr::LOCALHOST;

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Config {
    Host {
        #[serde(deserialize_with = "hex_key")]
        secret: SecretKey,
        port: NonZeroU16,
        #[serde(default)]
        relay: relay::Choice,
        #[serde(default)]
        portmap: bool,
        #[serde(default)]
        test: bool,
    },
    Guest {
        #[serde(deserialize_with = "hex_key")]
        peer: EndpointId,
        #[serde(default)]
        relay: relay::Choice,
        #[serde(default)]
        portmap: bool,
        #[serde(default)]
        test: bool,
        test_port: Option<NonZeroU16>,
    },
}

fn hex_key<'de, D: Deserializer<'de>, K: FromStr>(input: D) -> Result<K, D::Error> {
    let value = <&str>::deserialize(input)?;
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(D::Error::custom("invalid key"));
    }
    value.parse().map_err(|_| D::Error::custom("invalid key"))
}

fn config<T: serde::de::DeserializeOwned>(max: usize) -> Option<T> {
    let mut line = Zeroizing::new(Vec::new());
    io::stdin()
        .lock()
        .take(max as u64 + 1)
        .read_until(b'\n', &mut line)
        .ok()?;
    if line.len() > max || line.last() != Some(&b'\n') || !line.trim_ascii_start().starts_with(b"{")
    {
        return None;
    }
    serde_json::from_slice(&line).ok()
}

enum Route {
    Host(SocketAddr),
    Guest(TcpListener, EndpointAddr),
}

async fn start(config: Config) -> Option<(Endpoint, Route, serde_json::Value, RelayMap)> {
    let (test, relay, portmap, key, route) = match config {
        Config::Host {
            secret,
            port,
            test,
            relay,
            portmap,
        } => (
            test,
            relay,
            portmap,
            Some(secret),
            Route::Host((LOCAL, port.get()).into()),
        ),
        Config::Guest {
            peer,
            test,
            test_port,
            relay,
            portmap,
        } => {
            if test != test_port.is_some() {
                return None;
            }
            let mut addr = EndpointAddr::new(peer);
            if let Some(port) = test_port {
                addr = addr.with_ip_addr((LOCAL, port.get()).into());
            }
            let listener = TcpListener::bind((LOCAL, 0)).await.ok()?;
            (test, relay, portmap, None, Route::Guest(listener, addr))
        }
    };
    let relays = if test { RelayMap::empty() } else { relay.map() };
    let mut builder = if test {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(SocketAddr::from((LOCAL, 0)))
            .ok()?
            .net_report_config(NetReportConfig::minimal())
    } else {
        Endpoint::builder(presets::N0).relay_mode(RelayMode::Custom(relays.clone()))
    };
    let mut transport = QuicTransportConfig::builder().max_concurrent_uni_streams(0u32.into());
    if let Some(secret) = key {
        builder = builder.secret_key(secret).alpns(vec![ALPN.to_vec()]);
        transport = transport.max_concurrent_bidi_streams((MAX_STREAMS as u32).into());
    } else {
        transport = transport.max_concurrent_bidi_streams(0u32.into());
    }
    let endpoint = builder
        .portmapper_config(portmapper(test, portmap))
        .transport_config(transport.build())
        .bind()
        .await
        .ok()?;
    let mut ready = match &route {
        Route::Host(_) => json!({"id": endpoint.id().to_string()}),
        Route::Guest(socket, _) => json!({"port": socket.local_addr().ok()?.port()}),
    };
    if test {
        let sockets = endpoint.bound_sockets();
        let [socket] = sockets.as_slice() else {
            return None;
        };
        if socket.ip() != LOCAL {
            return None;
        }
        if matches!(route, Route::Host(_)) {
            ready["port"] = json!(socket.port());
        }
    } else if matches!(route, Route::Host(_)) {
        endpoint.online().await;
    }
    Some((endpoint, route, ready, relays))
}

type Streams = (SendStream, RecvStream);

fn portmapper(test: bool, enabled: bool) -> PortmapperConfig {
    if enabled && !test {
        PortmapperConfig::default()
    } else {
        PortmapperConfig::Disabled
    }
}

async fn forward(mut tcp: TcpStream, (send, receive): Streams) {
    // Preserve TCP half-closes and let the existing TLS service authenticate the bytes.
    let mut quic = tokio::io::join(receive, send);
    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut quic).await;
}

async fn host_peer(connection: Connection, target: SocketAddr, capacity: Arc<Semaphore>) {
    if connection.alpn() != ALPN {
        return;
    }
    let mut requests = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = requests.join_next() => {},
            streams = connection.accept_bi() => {
                let Ok(streams) = streams else { break };
                let Ok(slot) = capacity.clone().try_acquire_owned() else { continue };
                requests.spawn(async move {
                    let _slot = slot;
                    if let Ok(Ok(tcp)) = timeout(SETUP, TcpStream::connect(target)).await {
                        forward(tcp, streams).await;
                    }
                });
            }
            _ = tokio::time::sleep(Duration::from_secs(60)), if requests.is_empty() => break,
        }
    }
}

async fn host(endpoint: &Endpoint, target: SocketAddr) {
    let capacity = Arc::new(Semaphore::new(MAX_STREAMS));
    let mut peers = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = peers.join_next() => {},
            offer = endpoint.accept() => {
                let Some(offer) = offer else { break };
                if peers.len() >= MAX_PEERS {
                    offer.refuse();
                    continue;
                }
                let slots = capacity.clone();
                peers.spawn(async move {
                    if let Ok(Ok(conn)) = timeout(SETUP, offer).await {
                        host_peer(conn, target, slots).await;
                    }
                });
            }
        }
    }
}

struct Remote {
    peer: EndpointAddr,
    endpoint: Endpoint,
    session: Mutex<Option<Connection>>,
    updates: watch::Sender<Option<Connection>>,
}

impl Remote {
    async fn stream(&self) -> Option<Streams> {
        let mut session = self.session.lock().await;
        if let Some(conn) = session.as_ref()
            && conn.close_reason().is_none()
            && let Ok(streams) = conn.open_bi().await
        {
            return Some(streams);
        }
        // Only retry before handing the stream to the TLS client. Never replay a request.
        let conn = self.endpoint.connect(self.peer.clone(), ALPN).await.ok()?;
        let streams = conn.open_bi().await.ok()?;
        let _ = self.updates.send(Some(conn.clone()));
        *session = Some(conn);
        Some(streams)
    }
}

async fn guest(endpoint: &Endpoint, socket: TcpListener, peer: EndpointAddr) {
    let (updates, sessions) = watch::channel(None);
    let remote = Arc::new(Remote {
        endpoint: endpoint.clone(),
        peer,
        session: Mutex::new(None),
        updates,
    });
    let monitor = network::monitor(sessions);
    tokio::pin!(monitor);
    let mut requests = JoinSet::new();
    loop {
        tokio::select! {
            _ = &mut monitor => break,
            Some(_) = requests.join_next() => {},
            client = socket.accept(), if requests.len() < MAX_STREAMS => {
                let Ok((tcp, _)) = client else { break };
                let remote = remote.clone();
                requests.spawn(async move {
                    if let Ok(Some(streams)) = timeout(SETUP, remote.stream()).await {
                        forward(tcp, streams).await;
                    }
                });
            }
        }
    }
}

async fn run() -> bool {
    let Some(config) = config(1024) else {
        return false;
    };
    let (close, mut closing) = oneshot::channel();
    let (commands, updates) = watch::channel(RelayMap::empty());
    std::thread::spawn(move || {
        relay::read(io::stdin().lock(), commands);
        let _ = close.send(());
    });
    let started = tokio::select! {
        result = timeout(SETUP, start(config)) => result,
        _ = &mut closing => return true,
    };
    let Ok(Some((endpoint, route, ready, relays))) = started else {
        return false;
    };
    if writeln!(io::stdout().lock(), "{ready}").is_err() {
        return false;
    }
    let serving = async {
        match route {
            Route::Host(addr) => host(&endpoint, addr).await,
            Route::Guest(socket, peer) => guest(&endpoint, socket, peer).await,
        }
    };
    let shutdown = tokio::select! {
        _ = serving => false,
        _ = closing => true,
        result = relay::control(&endpoint, &relays, updates), if !relays.is_empty() => result,
    };
    let _ = timeout(Duration::from_secs(2), endpoint.close()).await;
    shutdown
}

#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let success = match (args.next(), args.next()) {
        (None, _) => run().await,
        (Some(name), None) if name == "net-check" => network::check().await.is_ok(),
        (Some(name), None) => blobs::run(name.to_str().unwrap_or_default()).await.is_ok(),
        _ => false,
    };
    if success {
        ExitCode::SUCCESS
    } else {
        eprintln!("Atlas Internet unavailable");
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portmapping_requires_explicit_opt_in_outside_test_mode() {
        for (test, requested) in [(true, true), (false, false), (true, false)] {
            assert!(matches!(
                portmapper(test, requested),
                PortmapperConfig::Disabled
            ));
        }
        assert!(matches!(
            portmapper(false, true),
            PortmapperConfig::Enabled { .. }
        ));
        let host: Config = serde_json::from_str(
            &json!({"mode":"host","secret":"ab".repeat(32),"port":1234}).to_string(),
        )
        .unwrap();
        assert!(matches!(host, Config::Host { portmap: false, .. }));
    }

    #[tokio::test]
    async fn fresh_stream_after_quic_disconnect() {
        let host = Config::Host {
            secret: SecretKey::generate(),
            port: NonZeroU16::MIN,
            relay: relay::Choice::default(),
            test: true,
            portmap: false,
        };
        let (server, _, info, relays) = start(host).await.unwrap();
        assert!(relays.is_empty());
        let guest = Config::Guest {
            peer: server.id(),
            relay: relay::Choice::default(),
            test: true,
            portmap: false,
            test_port: NonZeroU16::new(info["port"].as_u64().unwrap() as u16),
        };
        let (endpoint, Route::Guest(_, peer), _, relays) = start(guest).await.unwrap() else {
            unreachable!()
        };
        assert!(relays.is_empty());
        let remote = Remote {
            peer,
            endpoint,
            session: Mutex::new(None),
            updates: watch::channel(None).0,
        };
        for _ in 0..2 {
            timeout(SETUP, async {
                let accept = async {
                    let connection = server.accept().await.unwrap().await.unwrap();
                    let (_, mut reader) = connection.accept_bi().await.unwrap();
                    assert_eq!(reader.read_to_end(4).await.unwrap(), b"test");
                    connection.close(0u32.into(), b"end");
                };
                let send = async {
                    let (mut writer, _) = remote.stream().await.unwrap();
                    writer.write_all(b"test").await.unwrap();
                    writer.finish().unwrap();
                    remote.session.lock().await.as_ref().unwrap().closed().await;
                };
                tokio::join!(accept, send);
            })
            .await
            .unwrap();
        }
        remote.endpoint.close().await;
        server.close().await;
    }
}
