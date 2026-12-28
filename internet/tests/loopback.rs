use std::{net::Ipv4Addr, process::Stdio, time::Duration};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time::timeout,
};

const WAIT: Duration = Duration::from_secs(8);
const LOCAL: Ipv4Addr = Ipv4Addr::LOCALHOST;

async fn spawn(config: &Value) -> Child {
    assert_eq!(config["test"], true);
    let mut child = Command::new(env!("CARGO_BIN_EXE_atlas-internet"))
        .kill_on_drop(true)
        .env_clear()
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

async fn start(config: Value) -> (Child, Value) {
    let mut child = spawn(&config).await;
    let mut line = String::new();
    timeout(
        WAIT,
        BufReader::with_capacity(1, child.stdout.as_mut().unwrap()).read_line(&mut line),
    )
    .await
    .unwrap()
    .unwrap();
    let value = serde_json::from_str(&line).unwrap();
    (child, value)
}

async fn stop(mut child: Child) {
    drop(child.stdin.take());
    let result = timeout(Duration::from_secs(3), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(result.status.success());
    assert!(result.stdout.is_empty() && result.stderr.is_empty());
}

#[tokio::test]
async fn parallel_streams_and_half_close() {
    timeout(WAIT, async {
        let local = TcpListener::bind((LOCAL, 0)).await.unwrap();
        let target = local.local_addr().unwrap().port();
        let (host, info) =
            start(json!({"mode":"host","secret":"ab".repeat(32),"test":true,"port":target})).await;
        let id = info["id"].as_str().unwrap();
        assert_eq!(id.len(), 64);
        assert!(
            id.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
        assert_ne!(id, "ab".repeat(32));
        assert_eq!(info.as_object().unwrap().len(), 2);
        let (guest, ready) =
            start(json!({"mode":"guest","peer":id,"test":true,"test_port":info["port"]})).await;
        let port = ready["port"].as_u64().unwrap() as u16;
        assert_eq!(ready.as_object().unwrap().len(), 1);
        let mut long = TcpStream::connect((LOCAL, port)).await.unwrap();
        long.write_all(b"ping").await.unwrap();
        let (mut upstream, peer) = local.accept().await.unwrap();
        assert_eq!(peer.ip(), LOCAL);
        let mut ping = [0; 4];
        upstream.read_exact(&mut ping).await.unwrap();
        assert_eq!(&ping, b"ping");

        let mut workers = tokio::task::JoinSet::new();
        for n in 0..8 {
            workers.spawn(async move {
                let mut client = TcpStream::connect((LOCAL, port)).await.unwrap();
                let data = vec![n; 131072];
                client.write_all(&data).await.unwrap();
                client.shutdown().await.unwrap();
                let mut response = Vec::new();
                client.read_to_end(&mut response).await.unwrap();
                assert_eq!(response, data);
            });
        }
        for _ in 0..8 {
            let (mut stream, peer) = local.accept().await.unwrap();
            assert_eq!(peer.ip(), LOCAL);
            let mut data = Vec::new();
            stream.read_to_end(&mut data).await.unwrap();
            stream.write_all(&data).await.unwrap();
        }
        while let Some(done) = workers.join_next().await {
            done.unwrap();
        }
        upstream.write_all(b"pong").await.unwrap();
        long.read_exact(&mut ping).await.unwrap();
        assert_eq!(&ping, b"pong");
        stop(guest).await;
        stop(host).await;
        assert!(TcpStream::connect((LOCAL, port)).await.is_err());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn relay_commands_keep_the_live_stream_and_listener() {
    timeout(WAIT, async {
        let local = TcpListener::bind((LOCAL, 0)).await.unwrap();
        let (mut host, info) = start(json!({
            "mode":"host", "secret":"ac".repeat(32), "port":local.local_addr().unwrap().port(),
            "test":true, "relay":"eu"
        }))
        .await;
        let (mut guest, ready) = start(json!({
            "mode":"guest", "peer":info["id"], "test":true, "test_port":info["port"], "relay":"usw"
        }))
        .await;
        let port = ready["port"].as_u64().unwrap() as u16;
        let mut client = TcpStream::connect((LOCAL, port)).await.unwrap();
        client.write_all(b"one").await.unwrap();
        let (mut upstream, _) = local.accept().await.unwrap();
        let mut data = [0; 3];
        upstream.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"one");

        for child in [&mut host, &mut guest] {
            let input = child.stdin.as_mut().unwrap();
            input.write_all(&[b' '; 4096]).await.unwrap();
            input
                .write_all(b"{}\n{\"relay\":\"other\"}\n")
                .await
                .unwrap();
            for name in ["use", "ap", "eu", "auto"] {
                let command = json!({"relay": name});
                input
                    .write_all(format!("{command}\n").as_bytes())
                    .await
                    .unwrap();
            }
        }
        upstream.write_all(b"two").await.unwrap();
        client.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"two");
        let mut second = TcpStream::connect((LOCAL, port)).await.unwrap();
        second.write_all(b"new").await.unwrap();
        let (mut next, _) = local.accept().await.unwrap();
        next.read_exact(&mut data).await.unwrap();
        assert_eq!(&data, b"new");
        stop(guest).await;
        stop(host).await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn invalid_settings_do_not_leak_secrets_or_open_a_listener() {
    let secret = "fb".repeat(32);
    for config in [
        json!({"mode":"host","secret":secret,"port":0,"test":true}),
        json!({"mode":"host","secret":secret.to_uppercase(),"port":1234,"test":true}),
        json!({"mode":"host","secret":secret,"port":1234,"target":"example.invalid","test":true}),
        json!({"mode":"host","secret":secret,"port":1234,"relay":"https://example.invalid","test":true}),
        json!({"mode":"host","secret":secret,"port":1234,"relay":{"eu":null},"test":true}),
        json!({"mode":"guest","peer":"short","test":true,"test_port":1234}),
        json!({"mode":"guest","peer":iroh::SecretKey::generate().public().to_string(),"test":true,"test_port":1234,"relay":null}),
        json!({"mode":"guest","peer":iroh::SecretKey::generate().public().to_string(),"test":true}),
    ] {
        let mut child = spawn(&config).await;
        // Hold the stdin pipe open: rejection must happen before the parent disconnects.
        let _stdin = child.stdin.take();
        let result = timeout(WAIT, child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert_eq!(result.stderr, b"Atlas Internet unavailable\n");
    }
}
