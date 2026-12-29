//! Exercise the real child process and the iroh QUIC + BAO wire protocol.
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    net::UdpSocket,
    os::unix::fs::{OpenOptionsExt, symlink},
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

const WAIT: Duration = Duration::from_secs(12);

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "atlas-snapshot-{}",
            iroh::SecretKey::generate().public()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn offer(&self) -> Value {
        json!({"path":self.0.join("snapshot"),"secret":"cd".repeat(32),
            "client":"ab".repeat(32),"test":true,"portmap":true,"relay":["eu","use"]})
    }
    fn fetch(&self, ready: &Value, size: usize) -> Value {
        json!({"path":self.0.join("output"),"peer":ready["id"],"client":"ab".repeat(32),
           "hash":ready["hash"],"test_port":ready["port"],"test":true,"portmap":true,"relay":["eu","ap"],"size":size})
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

async fn start(mode: &str, config: &Value) -> Child {
    assert!(mode == "info" || config["test"] == true || config["test_port"].is_number());
    let mut child = Command::new(env!("CARGO_BIN_EXE_atlas-internet"))
        .arg(format!("blob-{mode}"))
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(format!("{config}\n").as_bytes())
        .await
        .unwrap();
    child
}
async fn next(child: &mut Child) -> Value {
    let mut line = String::new();
    let mut reader = BufReader::with_capacity(1, child.stdout.as_mut().unwrap());
    timeout(WAIT, reader.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}
async fn finish(child: Child, success: bool) -> Vec<Value> {
    let out = timeout(WAIT, child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        out.status.success(),
        success,
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    if success {
        assert!(out.stderr.is_empty());
    } else {
        assert_eq!(out.stderr, b"Atlas Internet unavailable\n");
    }
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[tokio::test]
async fn kill_restart_and_resume_real_transfer() {
    let fixture = Fixture::new();
    let mut offer = fixture.offer();
    let port = UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    offer["test_port"] = json!(port);
    let mut data = vec![0; 8 * 1024 * 1024 + 57];
    for (i, b) in data.iter_mut().enumerate() {
        *b = (i * 17 + i / 47) as u8;
    }
    let hash = blake3::hash(&data).to_hex().to_string();
    fs::write(fixture.0.join("snapshot"), &data).unwrap();
    let id = iroh::SecretKey::from_bytes(&[0xcd; 32])
        .public()
        .to_string();
    let info = finish(start("info", &offer).await, true).await;
    assert_eq!(info, [json!({"id":id,"hash":hash})]);
    let mut host = start("serve", &offer).await;
    let ready = next(&mut host).await;
    assert_eq!(ready, json!({"id":id,"hash":hash,"port":port}));
    let fetch = fixture.fetch(&ready, data.len());
    let mut child = start("fetch", &fetch).await;
    let first = next(&mut child).await;
    assert!(first["rtt_ms"].is_u64());
    assert_eq!(
        first,
        json!({"bytes":0,"route":"direct","rtt_ms":first["rtt_ms"]})
    );
    assert!(next(&mut child).await["bytes"].as_u64().unwrap() > 0);
    child.kill().await.unwrap();
    let partial = fixture.0.join(format!(".{hash}.part"));
    let length = fs::metadata(&partial).unwrap().len();
    assert!((1..data.len() as u64).contains(&length));
    let dest = fixture.0.join("output");
    assert!(!dest.exists());
    let events = finish(start("fetch", &fetch).await, true).await;
    assert_eq!(
        events[0],
        json!({"bytes":length/16384*16384,"route":"direct","rtt_ms":events[0]["rtt_ms"]})
    );
    assert!(events.iter().all(|e| e["rtt_ms"].is_u64()));
    assert!(
        events
            .windows(2)
            .all(|pair| pair[0]["bytes"].as_u64() <= pair[1]["bytes"].as_u64())
    );
    assert_eq!(
        *events.last().unwrap(),
        json!({"done":true,"bytes":data.len(),"route":"direct","rtt_ms":events.last().unwrap()["rtt_ms"]})
    );
    assert_eq!(fs::read(dest).unwrap(), data);
    assert!(!partial.exists());
    assert!(finish(host, true).await.is_empty());
    let mut reopened = start("serve", &offer).await;
    assert_eq!(next(&mut reopened).await, ready);
    assert!(finish(reopened, true).await.is_empty());
}

#[tokio::test]
async fn only_the_authorized_client_and_exact_snapshot_are_accepted() {
    let fixture = Fixture::new();
    let data = b"one encrypted file";
    fs::write(fixture.0.join("snapshot"), data).unwrap();
    let mut host = start("serve", &fixture.offer()).await;
    let ready = next(&mut host).await;
    let fetch = fixture.fetch(&ready, data.len());
    let dest = fixture.0.join("output");
    for (key, value) in [
        ("client", json!("44".repeat(32))),
        ("hash", json!("dd".repeat(32))),
        ("size", json!(data.len() - 1)),
        ("size", json!(data.len() + 1)),
        ("size", json!(0)),
        ("size", json!(132 * 1024 * 1024 + 1)),
        ("test", json!(false)),
        ("portmap", json!("yes")),
        ("test_port", Value::Null),
        ("relay", json!("custom")),
        ("addr", json!("127.0.0.1")),
    ] {
        let mut bad = fetch.clone();
        bad[key] = value;
        let events = finish(start("fetch", &bad).await, false).await;
        assert!(events.is_empty());
        assert!(!dest.exists());
    }
    let events = finish(start("fetch", &fetch).await, true).await;
    assert_eq!(events.last().unwrap()["done"], true);
    assert_eq!(fs::read(&dest).unwrap(), data);
    assert!(finish(start("fetch", &fetch).await, false).await.is_empty());
    assert_eq!(fs::read(dest).unwrap(), data);
    assert!(finish(host, true).await.is_empty());
}

#[tokio::test]
async fn paths_are_anchored_and_oversized_or_corrupted_files_are_refused() {
    let fixture = Fixture::new();
    let outside = Fixture::new();
    let secret = outside.0.join("sensitive");
    fs::write(&secret, b"protected").unwrap();
    let mut offer = fixture.offer();
    let source = fixture.0.join("snapshot");
    symlink(&secret, &source).unwrap();
    assert!(finish(start("info", &offer).await, false).await.is_empty());
    fs::remove_file(&source).unwrap();
    File::create(&source)
        .unwrap()
        .set_len(132 * 1024 * 1024 + 1)
        .unwrap();
    assert!(finish(start("info", &offer).await, false).await.is_empty());
    symlink(&outside.0, fixture.0.join("alias")).unwrap();
    for path in [
        fixture.0.join("alias/sensitive"),
        fixture.0.join("../sensitive"),
        PathBuf::from("snapshot"),
    ] {
        offer["path"] = json!(path);
        assert!(finish(start("info", &offer).await, false).await.is_empty());
    }
    fs::write(&source, b"blob").unwrap();
    let mut host = start("serve", &fixture.offer()).await;
    let ready = next(&mut host).await;
    let hash = ready["hash"].as_str().unwrap();
    let partial = fixture.0.join(format!(".{hash}.part"));
    let fetch = fixture.fetch(&ready, 4);
    symlink(&secret, &partial).unwrap();
    assert!(finish(start("fetch", &fetch).await, false).await.is_empty());
    fs::remove_file(&partial).unwrap();
    fs::hard_link(&secret, &partial).unwrap();
    assert!(finish(start("fetch", &fetch).await, false).await.is_empty());
    fs::remove_file(&partial).unwrap();
    OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(&partial)
        .unwrap()
        .write_all(b"oops")
        .unwrap();
    assert!(finish(start("fetch", &fetch).await, false).await.is_empty());
    assert_eq!(fs::metadata(&partial).unwrap().len(), 0);
    assert!(!fixture.0.join("output").exists());
    assert_eq!(fs::read(&secret).unwrap(), b"protected");
    assert!(finish(host, true).await.is_empty());
}
