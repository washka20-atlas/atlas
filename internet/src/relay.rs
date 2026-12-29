use std::io::{self, BufRead, Read, Write};

use iroh::{Endpoint, RelayConfig, RelayMap, RelayUrl, Watcher, defaults::prod};
use serde::{Deserialize, Deserializer, de::Error};
use serde_json::json;
use tokio::sync::watch;

type Region = (&'static str, fn() -> RelayConfig);
pub(crate) const REGIONS: [Region; 4] = [
    ("eu", prod::default_eu_relay),
    ("use", prod::default_na_east_relay),
    ("usw", prod::default_na_west_relay),
    ("ap", prod::default_ap_relay),
];
const MAX_COMMAND: usize = 128;

#[derive(Default)]
pub struct Choice(Vec<RelayConfig>);

impl<'de> Deserialize<'de> for Choice {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Selection {
            Single(String),
            Multiple(Vec<String>),
        }
        let names = match Selection::deserialize(input)? {
            Selection::Single(name) if name == "auto" => return Ok(Self::default()),
            Selection::Single(name) => vec![name],
            Selection::Multiple(names) if (2..=4).contains(&names.len()) => names,
            _ => return Err(D::Error::custom("invalid relay count")),
        };
        let configs: Vec<_> = REGIONS
            .into_iter()
            .filter(|(region, _)| names.iter().any(|name| name == region))
            .map(|(_, config)| config())
            .collect();
        if configs.len() != names.len() {
            return Err(D::Error::custom("unknown or repeated relay"));
        }
        Ok(Self(configs))
    }
}

impl Choice {
    pub fn map(self) -> RelayMap {
        if self.0.is_empty() {
            prod::default_relay_map()
        } else {
            RelayMap::from_iter(self.0)
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    relay: Choice,
}

pub fn read(mut input: impl BufRead, commands: watch::Sender<RelayMap>) {
    let mut line = Vec::with_capacity(MAX_COMMAND);
    loop {
        line.clear();
        match input
            .by_ref()
            .take(MAX_COMMAND as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if !line.ends_with(b"\n") {
            // Discard the whole oversized frame, including any valid-looking suffix.
            if input.skip_until(b'\n').is_err() {
                break;
            }
            continue;
        }
        if line.trim_ascii_start().starts_with(b"{")
            && let Ok(command) = serde_json::from_slice::<Command>(&line)
            && commands.send(command.relay.map()).is_err()
        {
            break;
        }
    }
}

async fn switch(endpoint: &Endpoint, current: &RelayMap, next: RelayMap) {
    // The endpoint shares this map. Keep at least one candidate throughout the change.
    for config in next.relays::<Vec<_>>() {
        if !current.contains(&config.url) {
            endpoint.insert_relay(config.url.clone(), config).await;
        }
    }
    for url in current.urls::<Vec<_>>() {
        if !next.contains(&url) {
            endpoint.remove_relay(&url).await;
        }
    }
}

pub(crate) fn region(url: &RelayUrl) -> Option<&'static str> {
    REGIONS
        .into_iter()
        .find(|(_, config)| &config().url == url)
        .map(|(code, _)| code)
}

pub async fn control(
    endpoint: &Endpoint,
    current: &RelayMap,
    mut commands: watch::Receiver<RelayMap>,
) -> bool {
    let mut status = endpoint.home_relay_status();
    let mut active = "";
    loop {
        let connected = status
            .get()
            .iter()
            .filter(|relay| relay.is_connected())
            .find_map(|relay| region(relay.url()))
            .unwrap_or_default();
        if connected != active {
            active = connected;
            if writeln!(io::stdout().lock(), "{}", json!({"active": active})).is_err() {
                return false;
            }
        }
        tokio::select! {
            result = status.updated() => {
                if result.is_err() { return false; }
            }
            result = commands.changed() => {
                if result.is_err() { return true; }
                let next = commands.borrow_and_update().clone();
                switch(endpoint, current, next).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::{
        RelayMode,
        endpoint::{NetReportConfig, PortmapperConfig, presets},
    };

    fn commands(input: &str) -> RelayMap {
        let (sender, receiver) = watch::channel(RelayMap::empty());
        read(input.as_bytes(), sender);
        receiver.borrow().clone()
    }

    #[test]
    fn only_production_relays_are_selectable_and_reportable() {
        assert_eq!(
            commands("{\"relay\":\"auto\"}\n"),
            prod::default_relay_map()
        );
        for (code, host) in [
            ("eu", prod::EU_RELAY_HOSTNAME),
            ("use", prod::NA_EAST_RELAY_HOSTNAME),
            ("usw", prod::NA_WEST_RELAY_HOSTNAME),
            ("ap", prod::AP_RELAY_HOSTNAME),
        ] {
            let map = commands(&format!("{}\n", json!({"relay": code})));
            let urls = map.urls::<Vec<_>>();
            assert_eq!(urls.len(), 1);
            assert_eq!(urls[0].host_str(), Some(host));
            assert_eq!(region(&urls[0]), Some(code));
        }
        assert_eq!(region(&"https://example.invalid".parse().unwrap()), None);
    }

    #[test]
    fn automatic_selection_requires_distinct_known_regions() {
        let chosen = commands("{\"relay\":[\"use\",\"eu\"]}\n");
        assert_eq!(
            chosen,
            RelayMap::from_iter([prod::default_na_east_relay(), prod::default_eu_relay()])
        );
        assert_eq!(
            commands("{\"relay\":[\"use\",\"usw\",\"ap\",\"eu\"]}\n"),
            prod::default_relay_map()
        );
        for invalid in [
            json!([]),
            json!(["eu"]),
            json!(["eu", "eu"]),
            json!(["eu", "auto"]),
            json!(["eu", "other"]),
            json!(["eu", "use", "ap", "usw", "ap"]),
        ] {
            assert!(commands(&format!("{}\n", json!({"relay":invalid}))).is_empty());
        }
    }

    #[test]
    fn reject_invalid_frames_and_resume_at_the_next_line() {
        for line in [
            r#"{"relay":"eu","port":1}"#,
            r#"{"relay":"eu","relay":"ap"}"#,
            r#"{"relay":"https://example.invalid"}"#,
            r#"{"relay":{"eu":null}}"#,
            r#"["eu"]"#,
            r#"{}"#,
        ] {
            assert!(commands(&format!("{line}\n")).is_empty());
        }
        let oversized = format!("{}{{\"relay\":\"eu\"}}\n", " ".repeat(MAX_COMMAND));
        assert!(commands(&oversized).is_empty());
        let input = format!("{oversized}{{\"relay\":\"ap\"}}\n{{\"relay\":\"eu\"}}");
        assert_eq!(
            commands(&input),
            RelayMap::from_iter([prod::default_ap_relay()])
        );
    }

    #[tokio::test]
    async fn switch_updates_the_bound_endpoint_in_place() {
        let first = "https://127.0.0.1:1";
        let second = "https://127.0.0.1:2";
        let current = RelayMap::try_from_iter([first]).unwrap();
        let endpoint = Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(std::net::SocketAddr::from((crate::LOCAL, 0)))
            .unwrap()
            .net_report_config(NetReportConfig::minimal())
            .portmapper_config(PortmapperConfig::Disabled)
            .relay_mode(RelayMode::Custom(current.clone()))
            .bind()
            .await
            .unwrap();
        let id = endpoint.id();
        let sockets = endpoint.bound_sockets();
        for urls in [vec![second], vec![first, second], vec![first]] {
            let expected = RelayMap::try_from_iter(urls).unwrap();
            switch(&endpoint, &current, expected.clone()).await;
            assert_eq!(current, expected);
            assert_eq!(endpoint.id(), id);
            assert_eq!(endpoint.bound_sockets(), sockets);
        }
        endpoint.close().await;
    }
}
