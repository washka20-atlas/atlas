//! Private owner commands. Never dispatch these from a plugin request.
use serde::Deserialize;
use serde_json::{Map, Value};
use std::env;
use std::error::Error;
use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const LIMIT: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteRequest {
    name: String,
    workspace: PathBuf,
    args: Map<String, Value>,
    operation_id: Option<String>,
}

fn validate(input: &[u8]) -> Result<(), Box<dyn Error>> {
    let request: WriteRequest = serde_json::from_slice(input)?;
    if !request.workspace.is_absolute()
        || request.operation_id.is_some_and(|id| {
            id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        })
    {
        return Err("Проверьте папку и идентификатор операции".into());
    }
    let board = request.args.get("board_id");
    match request.name.as_str() {
        "library_create" if board.is_none() => Ok(()),
        "library_append"
        | "library_edit"
        | "library_undo"
        | "library_rename"
        | "library_variant"
        | "create_screen_variant"
        | "edit_screen_variant"
        | "mark_comment_ready"
            if matches!(board, Some(Value::String(id)) if !id.is_empty() && !id.starts_with("shared-")) =>
        {
            Ok(())
        }
        _ => Err("Недоступная операция с библиотекой".into()),
    }
}

fn host(database: &Path) -> Result<Command, Box<dyn Error>> {
    let core = env::current_exe()?;
    let components = crate::components::Store::from_bundle(database)?;
    let host = match &components {
        Some(store) => store.verified("desktop")?.join("MacOS/atlas-host"),
        None => core.with_file_name("atlas-host"),
    };
    if !host.symlink_metadata()?.is_file() {
        return Err("Недоступна встроенная служба библиотеки".into());
    }
    let mut launch = Command::new(host);
    if let Some(store) = components {
        let team = store.path("team")?;
        launch
            .env("ATLAS_TRUSTED_CORE", core)
            .env("ATLAS_COMPONENT_PROFILE", database)
            .env("ATLAS_INTERNET_BINARY", team.join("atlas-internet"))
            .env("ATLAS_RELAY_BINARY", team.join("atlas-sync"));
    } else {
        launch
            .env_remove("ATLAS_TRUSTED_CORE")
            .env_remove("ATLAS_COMPONENT_PROFILE");
    }
    Ok(launch)
}

pub(super) fn protect(database: &Path) -> Result<(), Box<dyn Error>> {
    // Keep normal standalone imports independent of the library process.
    let snapshot = database
        .parent()
        .ok_or("Нет папки профиля")?
        .join("Upgrade-0.5.0");
    let manifest = snapshot.join("manifest.json");
    if snapshot.try_exists()? || snapshot.is_symlink() {
        if !snapshot.symlink_metadata()?.is_dir() || !manifest.symlink_metadata()?.is_file() {
            return Err("Повреждён снимок библиотеки".into());
        }
        let data: Value = serde_json::from_slice(&std::fs::read(manifest)?)?;
        let files = data["files"]
            .as_object()
            .ok_or("Нет списка файлов снимка")?;
        if data["schema"] != 1
            || (files.contains_key("library.sqlite3")
                && !snapshot
                    .join("library.sqlite3")
                    .symlink_metadata()?
                    .is_file())
        {
            return Err("Повреждён снимок библиотеки".into());
        }
    } else if !host(database)?
        .arg("preflight")
        .arg(database)
        .stdin(Stdio::null())
        .status()?
        .success()
    {
        return Err("Не удалось сохранить копию библиотеки. Запись отменена.".into());
    }
    Ok(())
}

fn write(database: &Path) -> Result<(), Box<dyn Error>> {
    let mut input = Vec::new();
    io::stdin().take(LIMIT + 1).read_to_end(&mut input)?;
    if input.len() as u64 > LIMIT {
        return Err("Слишком большой запрос".into());
    }
    validate(&input)?;
    if !database.symlink_metadata()?.is_file() {
        return Err("Не найдена библиотека".into());
    }
    let mut child = host(database)?
        .arg("legacy-write")
        .arg(database)
        .stdin(Stdio::piped())
        .spawn()?;
    let sent = child
        .stdin
        .take()
        .ok_or("Недоступен канал записи")?
        .write_all(&input);
    let status = child.wait()?;
    sent?;
    if !status.success() {
        return Err("Служба записи остановилась".into());
    }
    Ok(())
}

pub(super) fn dispatch(path: &OsStr, command: &[String]) -> Result<bool, Box<dyn Error>> {
    let database = Path::new(path);
    let Some((op, args)) = command.split_first() else {
        return Ok(false);
    };
    if !matches!(
        op.as_str(),
        "legacy-write" | "legacy-host" | "recover-profile" | "mcp"
    ) {
        return Ok(false);
    }
    if !database.is_absolute() || database.file_name() != Some(OsStr::new("library.sqlite3")) {
        return Err("Неверный путь к библиотеке".into());
    }
    match (op.as_str(), args) {
        ("legacy-write", []) => write(database)?,
        ("mcp", [workspace]) if Path::new(workspace).is_absolute() && !database.is_symlink() => {
            return Err(host(database)?
                .arg("mcp")
                .arg(workspace)
                .env(
                    "ATLAS_STATE_DIR",
                    database.parent().ok_or("Нет папки профиля")?,
                )
                .exec()
                .into());
        }
        ("recover-profile", [output]) if Path::new(output).is_absolute() => {
            return Err(host(database)?
                .arg("recover-profile")
                .arg(database.parent().ok_or("Нет папки профиля")?)
                .arg(output)
                .exec()
                .into());
        }
        ("legacy-host", [root_flag, root, state_flag, state, rest @ ..])
            if root_flag == "--root"
                && state_flag == "--state"
                && Path::new(state).join("library.sqlite3") == database
                && (rest.is_empty()
                    || matches!(rest, [flag, port] if flag == "--port" && port.parse::<u16>().is_ok())) =>
        {
            let mut host = host(database)?;
            let assets = Path::new(host.get_program()).with_file_name("../Resources/ROOT");
            if Path::new(root).canonicalize()? != assets.canonicalize()? || database.is_symlink() {
                return Err("Неверный каталог приложения или библиотеки".into());
            }
            // Preserve the Swift lifetime pipe, stdout handshake and shutdown signals.
            return Err(host.args(args).exec().into());
        }
        _ => return Err("Неверные параметры службы".into()),
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn owner_commands_are_not_an_arbitrary_bridge() {
        let request = json!({"workspace":"/tmp/workspace", "name":"library_rename",
            "args":{"board_id":"local","title":"A","revision":"1.0"}});
        assert!(validate(request.to_string().as_bytes()).is_ok());
        for (key, value) in [
            ("name", json!("team")),
            ("workspace", json!("relative")),
            ("args", json!({"board_id":"shared-x"})),
            ("operation_id", json!("")),
            ("executable", json!("/tmp/untrusted")),
        ] {
            let mut denied = request.clone();
            denied[key] = value;
            assert!(validate(denied.to_string().as_bytes()).is_err());
        }
    }
}
