//! A single, expiring, read-only iroh-blobs provider. No shared blob store or
//! network-supplied names: the parent picks the file and both endpoint keys.
use bao_tree::{
    ChunkNum,
    io::{
        BaoContentItem,
        outboard::PreOrderOutboard,
        sync::{CreateOutboard, encode_ranges_validated},
    },
};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey,
    endpoint::{Connection, NetReportConfig, QuicTransportConfig, presets},
};
use iroh_blobs::{
    ALPN, Hash,
    get::fsm::{self, BlobContentNext, ConnectedNext, EndBlobNext},
    protocol::{GetRequest, Request},
    store::IROH_BLOCK_SIZE,
};
use rustix::fs::{self, AtFlags, Mode, OFlags, RenameFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs::File,
    io::{self, BufReader, BufWriter, Seek, Write},
    net::SocketAddr,
    num::NonZeroU16,
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::timeout,
};

use super::{LOCAL, SETUP, config, hex_key, network, portmapper, relay};

const MAX: u64 = 132 * 1024 * 1024;
const WINDOW: u32 = 2 * 1024 * 1024;
const BLOCK: u64 = IROH_BLOCK_SIZE.bytes() as u64;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offer {
    path: PathBuf,
    #[serde(deserialize_with = "hex_key")]
    secret: SecretKey,
    #[serde(deserialize_with = "hex_key")]
    client: SecretKey,
    relay: relay::Choice,
    #[serde(default)]
    portmap: bool,
    test: bool,
    test_port: Option<NonZeroU16>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fetch {
    path: PathBuf,
    #[serde(deserialize_with = "hex_key")]
    client: SecretKey,
    #[serde(deserialize_with = "hex_key")]
    peer: EndpointId,
    #[serde(deserialize_with = "hex_key")]
    hash: Hash,
    size: u64,
    relay: relay::Choice,
    #[serde(default)]
    portmap: bool,
    test: bool,
    test_port: Option<NonZeroU16>,
}

fn event(value: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()?;
    Ok(())
}

// Anchor every operation to directory descriptors, including publication.
fn location(path: &Path) -> Result<(File, &OsStr)> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut parts = path.components();
    if parts.next() != Some(Component::RootDir) {
        return Err("absolute path required".into());
    }
    let Some(Component::Normal(name)) = parts.next_back() else {
        return Err("missing file".into());
    };
    let mut dir = fs::open("/", flags, Mode::empty())?;
    for part in parts {
        let Component::Normal(segment) = part else {
            return Err("invalid path".into());
        };
        dir = fs::openat(dir, segment, flags, Mode::empty())?;
    }
    Ok((dir.into(), name))
}

fn open_file(dir: &File, name: &OsStr, partial: bool) -> Result<File> {
    let access = if partial {
        OFlags::RDWR | OFlags::CREATE
    } else {
        OFlags::RDONLY
    };
    let file = File::from(fs::openat(
        dir,
        name,
        access | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?);
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.len() > MAX
        || (partial && meta.mode() & 0o077 != 0)
    {
        return Err("invalid snapshot file".into());
    }
    Ok(file)
}

async fn endpoint(
    secret: SecretKey,
    relay: relay::Choice,
    test: bool,
    serve: bool,
    port: Option<NonZeroU16>,
    portmap: bool,
) -> Result<Endpoint> {
    let mut builder = if test {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(SocketAddr::from((LOCAL, port.map_or(0, NonZeroU16::get))))?
            .net_report_config(NetReportConfig::minimal())
    } else {
        Endpoint::builder(presets::N0).relay_mode(RelayMode::Custom(relay.map()))
    };
    if serve {
        builder = builder.alpns(vec![ALPN.to_vec()]);
    }
    let transport = QuicTransportConfig::builder()
        .max_concurrent_uni_streams(0u32.into())
        .max_concurrent_bidi_streams(u32::from(serve).into())
        .send_window(WINDOW.into())
        .receive_window(WINDOW.into())
        .stream_receive_window(WINDOW.into())
        .build();
    let node = builder
        .secret_key(secret)
        .portmapper_config(portmapper(test, portmap))
        .transport_config(transport)
        .bind()
        .await?;
    if test {
        if !matches!(node.bound_sockets().as_slice(), [socket] if socket.ip()==LOCAL && port.is_none_or(|value| socket.port()==value.get()))
        {
            return Err("loopback required".into());
        }
    } else if serve {
        node.online().await;
    }
    Ok(node)
}

struct Source {
    file: File,
    tree: PreOrderOutboard,
}

// Keep the synchronous BAO encoder off the QUIC reactor. Backpressure limits
// queued encoded data to two 128 KiB buffers irrespective of snapshot size.
struct Pipe(mpsc::Sender<Vec<u8>>);
impl Write for Pipe {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0
            .blocking_send(bytes.to_vec())
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

async fn send(conn: Connection, source: Arc<Source>) -> Result<()> {
    let (mut output, mut input) = timeout(SETUP, conn.accept_bi()).await??;
    let bytes = timeout(SETUP, input.read_to_end(128)).await??;
    let (Request::Get(req), []) = postcard::take_from_bytes(&bytes)? else {
        return Err("expected get".into());
    };
    let Some((0, ranges)) = req.ranges.as_single() else {
        return Err("expected raw blob".into());
    };
    let [first] = ranges.boundaries() else {
        return Err("expected suffix".into());
    };
    if req.hash != Hash::from(source.tree.root) || *first >= source.tree.tree.chunks() {
        return Err("unavailable".into());
    }
    output
        .write_all(&source.tree.tree.size().to_le_bytes())
        .await?;
    let (tx, mut rx) = mpsc::channel(2);
    let encoder = tokio::task::spawn_blocking(move || -> Result<()> {
        let mut writer = BufWriter::with_capacity(128 * 1024, Pipe(tx));
        encode_ranges_validated(&source.file, &source.tree, &req.ranges[0], &mut writer)?;
        writer.flush()?;
        Ok(())
    });
    while let Some(bytes) = rx.recv().await {
        output.write_all(&bytes).await?;
    }
    encoder.await??;
    output.finish()?;
    timeout(Duration::from_secs(30), output.stopped()).await??;
    Ok(())
}

async fn serve(node: &Endpoint, source: Arc<Source>, client: EndpointId) {
    let mut handshakes = JoinSet::new();
    let mut active = JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = active.join_next() => {},
            Some(result) = handshakes.join_next() => {
                if let Ok(Some(conn)) = result {
                    // A killed client never sends a QUIC close. Its authenticated
                    // replacement must not wait for the old stream to time out.
                    active.abort_all();
                    active.spawn(send(conn, source.clone()));
                }
            },
            offer = node.accept() => {
                let Some(offer) = offer else { return };
                if handshakes.len() >= 8 {
                    offer.refuse();
                    continue;
                }
                handshakes.spawn(async move {
                    let conn = timeout(SETUP, offer).await.ok()?.ok()?;
                    if conn.remote_id() != client || conn.alpn() != ALPN {
                        conn.close(1u32.into(), b"denied");
                        return None;
                    }
                    Some(conn)
                });
            }
        }
    }
}

async fn offer(input: Offer, publish: bool) -> Result<()> {
    let client = input.client.public();
    let id = input.secret.public();
    if client == id || (!input.test && input.test_port.is_some()) {
        return Err("invalid offer".into());
    }
    let (dir, name) = location(&input.path)?;
    let file = open_file(&dir, name, false)?;
    let size = file.metadata()?.len();
    if !(1..=MAX).contains(&size) {
        return Err("invalid size".into());
    }
    let tree =
        PreOrderOutboard::<Vec<u8>>::create_sized(BufReader::new(&file), size, IROH_BLOCK_SIZE)?;
    let mut ready = json!({"id":id.to_string(),"hash":tree.root.to_hex().to_string()});
    if !publish {
        return event(ready);
    }
    let (tx, mut eof) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = tx.send(());
    });
    let node = tokio::select! {
        result = timeout(SETUP, endpoint(input.secret, input.relay, input.test, true, input.test_port,input.portmap)) => result??,
        _ = &mut eof => return Ok(()),
    };
    if input.test {
        ready["port"] = json!(node.bound_sockets()[0].port());
    }
    event(ready)?;
    tokio::select! {
        _ = serve(&node, Arc::new(Source { file, tree }), client) => return Err("endpoint closed".into()),
        _ = eof => {},
    }
    let _ = timeout(Duration::from_secs(2), node.close()).await;
    Ok(())
}

fn progress(conn: &Connection, offset: u64) -> Result<()> {
    let (route, rtt) = network::selected(conn);
    event(json!({"bytes":offset,"route":route,"rtt_ms":rtt}))
}

async fn receive(
    conn: &Connection,
    file: &mut File,
    hash: Hash,
    size: u64,
    mut offset: u64,
) -> Result<()> {
    let req = GetRequest::blob_ranges(hash, (ChunkNum(offset / 1024)..).into());
    let connected = fsm::start(conn.clone(), req, Default::default())
        .next()
        .await?;
    let ConnectedNext::StartRoot(root) = connected.next().await? else {
        return Err("expected root".into());
    };
    let (mut content, total) = root.next().next().await?;
    if total != size {
        return Err("unexpected size".into());
    }
    progress(conn, offset)?;
    let mut reported = offset;
    let mut last_report = Instant::now();
    loop {
        match content.next().await {
            BlobContentNext::More((next, item)) => {
                content = next;
                if let BaoContentItem::Leaf(leaf) = item? {
                    if leaf.offset != offset || leaf.data.len() as u64 > size - offset {
                        return Err("unexpected range".into());
                    }
                    file.write_all(&leaf.data)?;
                    offset += leaf.data.len() as u64;
                    if offset - reported >= 256 * 1024
                        || last_report.elapsed() >= Duration::from_secs(1)
                    {
                        progress(conn, offset)?;
                        reported = offset;
                        last_report = Instant::now();
                    }
                }
            }
            BlobContentNext::Done(end) => {
                let EndBlobNext::Closing(done) = end.next() else {
                    return Err("unexpected children".into());
                };
                done.next().await?;
                break;
            }
        }
    }
    if offset != size {
        return Err("short blob".into());
    }
    Ok(())
}

async fn fetch(input: Fetch) -> Result<()> {
    let size = input.size;
    if !(1..=MAX).contains(&size)
        || input.test != input.test_port.is_some()
        || input.peer == input.client.public()
    {
        return Err("invalid transfer".into());
    }
    let (dir, name) = location(&input.path)?;
    let part = format!(".{}.part", input.hash.to_hex());
    if fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW).err() != Some(rustix::io::Errno::NOENT)
        || name == OsStr::new(&part)
    {
        return Err("destination exists".into());
    }
    let mut file = open_file(&dir, OsStr::new(&part), true)?;
    file.try_lock()?;
    let len = file.metadata()?.len();
    if len > size {
        return Err("oversize partial".into());
    }
    let mut path = ("unknown", None);
    if len < size {
        let offset = len / BLOCK * BLOCK;
        file.set_len(offset)?;
        file.seek(io::SeekFrom::Start(offset))?;
        let mut addr = EndpointAddr::new(input.peer);
        if let Some(port) = input.test_port {
            addr = addr.with_ip_addr((LOCAL, port.get()).into());
        }
        let node = timeout(
            SETUP,
            endpoint(
                input.client,
                input.relay,
                input.test,
                false,
                None,
                input.portmap,
            ),
        )
        .await??;
        let conn = timeout(SETUP, node.connect(addr, ALPN)).await??;
        // The parent applies an idle deadline to progress, not the whole transfer.
        receive(&conn, &mut file, input.hash, size, offset).await?;
        path = network::selected(&conn);
        let _ = timeout(Duration::from_secs(2), node.close()).await;
    }
    file.rewind()?;
    let digest = blake3::Hasher::new().update_reader(&file)?.finalize();
    if file.metadata()?.len() != size || Hash::from(digest) != input.hash {
        file.set_len(0)?;
        return Err("invalid snapshot".into());
    }
    file.sync_all()?;
    let held = file.metadata()?;
    let named = fs::statat(&dir, &part, AtFlags::SYMLINK_NOFOLLOW)?;
    if held.nlink() != 1 || named.st_ino != held.ino() || named.st_dev as u64 != held.dev() {
        return Err("partial file replaced".into());
    }
    fs::renameat_with(&dir, &part, &dir, name, RenameFlags::NOREPLACE)?;
    event(json!({"done":true,"bytes":size,"route":path.0,"rtt_ms":path.1}))
}

pub async fn run(name: &str) -> Result<()> {
    match name {
        "blob-info" | "blob-serve" => {
            offer(config(8192).ok_or("invalid input")?, name == "blob-serve").await
        }
        "blob-fetch" => fetch(config(8192).ok_or("invalid input")?).await,
        _ => Err("invalid command".into()),
    }
}
