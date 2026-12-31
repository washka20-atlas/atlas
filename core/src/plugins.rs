//! Local packages. The desktop shell supplies the profile; plug-ins have no process bridge.
use ed25519_dalek::{Signature, VerifyingKey};
mod local;
mod updates;
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::Path,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_PACKAGE: u64 = 4 * 1024 * 1024;
const MAX_CATALOG: usize = 32 * 1024 * 1024;
const MAX_ITEMS: usize = 256;
const CANVAS: &str = "atlas.canvas";
const ARTIFACTS: &str = "atlas.artifacts";
const LIBRARY: &str = "atlas.library";
const PANELS: [(&str, Option<&str>); 3] = [
    (ARTIFACTS, option_env!("ATLAS_ARTIFACTS_HASH")),
    (CANVAS, option_env!("ATLAS_CANVAS_HASH")),
    (LIBRARY, option_env!("ATLAS_LIBRARY_HASH")),
];
const SERVICES: [(&str, Option<&str>); 9] = [
    ("atlas.discussions", option_env!("ATLAS_DISCUSSIONS_HASH")),
    ("atlas.tasks", option_env!("ATLAS_TASKS_HASH")),
    ("atlas.assistants", option_env!("ATLAS_ASSISTANTS_HASH")),
    ("atlas.backups", option_env!("ATLAS_BACKUPS_HASH")),
    (
        "atlas.notifications",
        option_env!("ATLAS_NOTIFICATIONS_HASH"),
    ),
    ("atlas.tools", option_env!("ATLAS_TOOLS_HASH")),
    ("atlas.lessons", option_env!("ATLAS_LESSONS_HASH")),
    ("atlas.diagnostics", option_env!("ATLAS_DIAGNOSTICS_HASH")),
    ("atlas.team", option_env!("ATLAS_TEAM_HASH")),
];

const SECTIONS: [(&str, Option<&str>); 4] = [
    ("atlas.projects", option_env!("ATLAS_PROJECTS_HASH")),
    ("atlas.inbox", option_env!("ATLAS_INBOX_HASH")),
    ("atlas.screens", option_env!("ATLAS_SCREENS_HASH")),
    ("atlas.boards", option_env!("ATLAS_BOARDS_HASH")),
];

fn is_section(id: &str) -> bool {
    SECTIONS.iter().any(|entry| entry.0 == id)
}

fn builtins() -> impl Iterator<Item = (&'static str, Option<&'static str>)> {
    PANELS.into_iter().chain(SERVICES).chain(SECTIONS)
}

fn service_name(id: &str) -> Option<&str> {
    SERVICES
        .iter()
        .find(|(name, _)| *name == id)?
        .0
        .strip_prefix("atlas.")
}

fn builtin_hash(id: &str) -> Option<&'static str> {
    builtins().find(|(name, _)| *name == id)?.1
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Command {
    id: String,
    title: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    id: String,
    name: String,
    version: String,
    api: u32,
    data_version: u32,
    permissions: Vec<String>,
    dependencies: Vec<String>,
    commands: Vec<Command>,
    panel: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    manifest: Manifest,
    js: String,
    css: String,
}

fn valid_id(id: &str) -> bool {
    id.len() <= 100
        && id.contains('.')
        && id.split('.').all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && part
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
}

fn text(s: &str, limit: usize) -> bool {
    !s.trim().is_empty() && s.encode_utf16().count() <= limit && !s.chars().any(char::is_control)
}

impl Package {
    fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() as u64 > MAX_PACKAGE {
            return Err("Пакет больше 4 МиБ".into());
        }
        let package: Self = serde_json::from_slice(bytes)?;
        package.manifest.validate()?;
        if matches!(package.manifest.panel.as_str(), "service" | "section") {
            if !package.js.is_empty() || !package.css.is_empty() {
                return Err("Пакет службы не может содержать код или стили".into());
            }
        } else if package.js.trim().is_empty() {
            return Err("Пустой код плагина".into());
        }
        Ok(package)
    }
}
impl Manifest {
    fn validate(&self) -> Result<()> {
        let m = self;
        if !valid_id(&m.id)
            || !text(&m.name, 80)
            || m.api != 1
            || m.data_version != 1
            || m.version.len() > 64
            || m.version.split('.').count() != 3
            || !m
                .version
                .split('.')
                .all(|v| v.parse::<u32>().is_ok_and(|n| n.to_string() == v))
            || m.dependencies.len() > 32
            || !m.dependencies.iter().all(|d| valid_id(d))
            || m.commands.len() > 64
            || !m
                .commands
                .iter()
                .all(|c| valid_id(&c.id) && text(&c.title, 100))
        {
            return Err("Неверное описание или несовместимая версия плагина".into());
        }
        if is_section(&m.id) {
            if m.panel != "section"
                || m.permissions != ["library.read"]
                || !m.commands.is_empty()
                || !m.dependencies.is_empty()
            {
                return Err("Неверное описание раздела".into());
            }
            return Ok(());
        }
        if let Some(name) = service_name(&m.id) {
            if m.panel != "service"
                || m.permissions != [format!("{name}.use")]
                || !m.dependencies.is_empty()
                || !m.commands.is_empty()
            {
                return Err("Неподдерживаемые права или команды службы".into());
            }
            return Ok(());
        }
        let builtin = match m.id.as_str() {
            ARTIFACTS => Some(("document", "document.read")),
            CANVAS => Some(("canvas", "canvas.control")),
            LIBRARY => Some(("library", "library.read")),
            _ => None,
        };
        if let Some((panel, permission)) = builtin {
            if m.panel != panel
                || m.permissions != [permission]
                || !m.dependencies.is_empty()
                || m.commands.len() != 1
                || m.commands[0].id != format!("{}.open", m.id)
            {
                return Err("Неподдерживаемые права, зависимости или команды плагина".into());
            }
        } else if m.panel != "selection"
            || m.permissions != ["selection.read"]
            || m.dependencies.iter().any(|id| service_name(id).is_some())
            || m.commands.iter().any(|c| {
                c.id.strip_suffix(".open")
                    .is_some_and(|id| builtins().any(|(name, _)| name == id))
            })
        {
            return Err("Неподдерживаемые права панели".into());
        }
        Ok(())
    }
}

fn verify(bytes: &[u8], signature: &[u8], sandbox: bool, public_key: Option<&str>) -> Result<()> {
    if sandbox && signature.is_empty() {
        return Ok(());
    }
    let hex = public_key.ok_or("Ключ издателя плагинов не настроен")?;
    if hex.len() != 64 || !hex.is_ascii() {
        return Err("Неверный ключ издателя".into());
    }
    let mut key = [0; 32];
    for (i, b) in key.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)?
    }
    VerifyingKey::from_bytes(&key)?.verify_strict(bytes, &Signature::from_slice(signature)?)?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    manifest: Manifest,
    size: usize,
    hash: String,
    installed: bool,
    enabled: bool,
    has_data: bool,
    #[serde(skip)]
    bytes: Vec<u8>,
    #[serde(skip)]
    signature: Vec<u8>,
}
type Catalog = BTreeMap<String, Item>;
fn validated(
    bytes: &[u8],
    signature: &[u8],
    sandbox: bool,
    registry: Option<&Connection>,
) -> Result<(Package, String)> {
    let hash = format!("{:x}", Sha256::digest(bytes));
    let mut pinned = builtins()
        .find(|(_, digest)| *digest == Some(hash.as_str()))
        .map(|(id, _)| id);
    if pinned.is_none()
        && signature.is_empty()
        && let Some(db) = registry
    {
        pinned = updates::legacy_pin(db, &hash)?;
    }
    let local_pin = if pinned.is_none()
        && signature.is_empty()
        && let Some(db) = registry
    {
        local::pin(db, &hash)?
    } else {
        None
    };
    verify(
        bytes,
        signature,
        sandbox || pinned.is_some() || local_pin.is_some(),
        option_env!("ATLAS_PLUGIN_PUBLIC_KEY"),
    )?;
    let package = Package::parse(bytes)?;
    if let Some(id) = local_pin
        && (id != package.manifest.id || !local::eligible(&package.manifest))
    {
        return Err("Недопустимый локальный пакет".into());
    }
    if let Some(id) = pinned
        && id != package.manifest.id
    {
        return Err("Подмена ID встроенного пакета".into());
    }
    // Development profiles allow unsigned sample panels, never native services.
    if matches!(package.manifest.panel.as_str(), "service" | "section")
        && pinned.is_none()
        && signature.is_empty()
    {
        return Err("Не подтверждён издатель службы".into());
    }
    Ok((package, hash))
}

fn item(
    bytes: Vec<u8>,
    signature: Vec<u8>,
    sandbox: bool,
    registry: Option<&Connection>,
) -> Result<Item> {
    let (package, hash) = validated(&bytes, &signature, sandbox, registry)?;
    Ok(Item {
        manifest: package.manifest,
        size: bytes.len(),
        hash,
        installed: false,
        enabled: false,
        has_data: false,
        bytes,
        signature,
    })
}

fn bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    if !path.symlink_metadata()?.is_file() {
        return Err("Ожидался обычный файл".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("Превышен размер файла".into());
    }
    Ok(bytes)
}

fn catalog(db: &Connection, dir: Option<&Path>, sandbox: bool) -> Result<(Catalog, Vec<String>)> {
    let mut items = Catalog::new();
    let mut errors = Vec::new();
    let mut total = 0;
    let mut query =
        db.prepare("SELECT id,package,signature,enabled FROM all_packages WHERE ? OR enabled=1")?;
    let mut rows = query.query([dir.is_some()])?;
    while let Some(row) = rows.next()? {
        total += row.get_ref(1)?.as_blob()?.len();
        if total > MAX_CATALOG || items.len() >= MAX_ITEMS {
            return Err("Превышен размер реестра".into());
        }
        let id: String = row.get(0)?;
        match item(row.get(1)?, row.get(2)?, sandbox, Some(db)) {
            Ok(mut p) if p.manifest.id == id => {
                if updates::revoked(db, &p.hash)? {
                    errors.push(format!("Пакет {id} отозван"));
                    continue;
                }
                p.installed = true;
                p.enabled = row.get(3)?;
                items.insert(id, p);
            }
            _ => errors.push(format!("Проверка установленного пакета {id} не пройдена")),
        }
    }
    let Some(dir) = dir else {
        return Ok((items, errors));
    };
    for (id, _) in builtins() {
        if items.contains_key(id) {
            continue;
        }
        match updates::bundled(db, id) {
            Ok(Some(p)) => {
                if total + p.size > MAX_CATALOG || items.len() == MAX_ITEMS {
                    return Err("Превышен размер реестра".into());
                }
                total += p.size;
                items.insert(p.manifest.id.clone(), p);
            }
            Err(e) => errors.push(e.to_string()),
            _ => {}
        }
    }
    if dir.is_dir() && !dir.is_symlink() {
        let mut available = Vec::new();
        let mut duplicates = BTreeSet::new();
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().is_some_and(|ext| ext == "atlasplugin") {
                if available.len() == MAX_ITEMS {
                    errors.push("В папке больше 256 пакетов".into());
                    available.clear();
                    break;
                }
                available.push(path)
            }
        }
        available.sort();
        for path in available {
            let read = || -> Result<Item> {
                let sig = path.with_extension("atlasplugin.sig");
                let signature = if sig.try_exists()? {
                    bounded_file(&sig, 64)?
                } else {
                    Vec::new()
                };
                item(bounded_file(&path, MAX_PACKAGE)?, signature, sandbox, None)
            };
            match read() {
                Ok(p) => {
                    if updates::revoked(db, &p.hash)? {
                        errors.push("Пакет отозван".into());
                        continue;
                    }
                    let id = p.manifest.id.clone();
                    if duplicates.contains(&id)
                        || items.get(&id).is_some_and(|old| {
                            old.installed || builtin_hash(&id) == Some(old.hash.as_str())
                        })
                    {
                        continue;
                    }
                    if let Some(old) = items.remove(&id) {
                        total -= old.size;
                        errors.push(format!("Повтор ID {id}"));
                        duplicates.insert(id);
                    } else if total + p.size > MAX_CATALOG || items.len() == MAX_ITEMS {
                        errors.push("Каталог ограничен 32 МиБ и 256 пакетами".into());
                        break;
                    } else {
                        total += p.size;
                        items.insert(id, p);
                    }
                }
                Err(e) => errors.push(format!(
                    "{}: {}",
                    path.file_name().unwrap().to_string_lossy(),
                    e.to_string().chars().take(240).collect::<String>()
                )),
            }
        }
    }
    for (id, p) in &mut items {
        p.has_data = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM preferences WHERE id=?)",
            [id],
            |row| row.get(0),
        )?;
    }
    Ok((items, errors))
}

fn resolve<'a>(items: &'a Catalog, roots: &[String]) -> Result<Vec<&'a Item>> {
    fn visit<'a>(
        id: &str,
        items: &'a Catalog,
        seen: &mut BTreeSet<String>,
        order: &mut Vec<&'a Item>,
    ) -> Result<()> {
        if order.iter().any(|p| p.manifest.id == id) {
            return Ok(());
        }
        if !seen.insert(id.to_owned()) {
            return Err(format!("Цикл зависимостей: {id}").into());
        }
        let p = items
            .get(id)
            .ok_or_else(|| format!("Нет зависимости: {id}"))?;
        for dep in &p.manifest.dependencies {
            visit(dep, items, seen, order)?
        }
        order.push(p);
        Ok(())
    }
    let mut order = Vec::new();
    let mut seen = BTreeSet::new();
    for id in roots {
        visit(id, items, &mut seen, &mut order)?
    }
    let mut commands = BTreeSet::new();
    for p in items
        .values()
        .filter(|p| p.enabled || seen.contains(&p.manifest.id))
    {
        for c in &p.manifest.commands {
            if !commands.insert(&c.id) {
                return Err(format!("Конфликт команд: {}", c.id).into());
            }
        }
    }
    Ok(order)
}

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
struct Selection {
    document: String,
    screen: String,
    title: String,
    revision: i64,
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(tag = "type", deny_unknown_fields)]
enum Message {
    #[serde(rename = "command")]
    Command { request: String, command: String },
    #[serde(rename = "selection.changed")]
    Changed { selection: Option<Selection> },
    #[serde(rename = "result")]
    Reply {
        request: String,
        selection: Option<Selection>,
    },
    #[serde(rename = "error")]
    Error { request: String, code: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    installed: String,
    hash: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Catalog,
    LocalPreview {
        path: String,
    },
    LocalInstall {
        path: String,
        approval: String,
    },
    Extensions {
        #[serde(default)]
        mcp: bool,
    },
    Extension {
        id: String,
        sha256: String,
        #[serde(default)]
        mcp: bool,
    },
    ArtifactPanel,
    CanvasStatus,
    CanvasPanel,
    LibraryStatus,
    LibraryPanel,
    Handlers,
    Services,
    Runtime,
    RememberArtifact {
        document: String,
    },
    RefreshIndex,
    Channel {
        beta: bool,
    },
    CheckPackage {
        hash: String,
    },
    DiscardDownloads {
        hashes: Vec<String>,
    },
    Update {
        approved: BTreeMap<String, String>,
        #[serde(default)]
        enable: Vec<String>,
    },
    Rollback {
        id: String,
    },
    Inspect {
        document: String,
        screen: String,
        revision: i64,
    },
    Plan {
        ids: Vec<String>,
    },
    Enable {
        ids: Vec<String>,
        approved: BTreeMap<String, String>,
        #[serde(default)]
        only: bool,
    },
    Disable {
        id: String,
    },
    DisableAll,
    Remove {
        id: String,
        #[serde(default)]
        erase: bool,
        confirm: Option<String>,
    },
    RemoveAll {
        confirm: String,
        erase: bool,
    },
    Erase {
        id: String,
        confirm: String,
    },
    Prepare {
        id: String,
        document: String,
        screen: String,
        revision: i64,
        request: String,
        command: String,
        #[serde(default)]
        preview: bool,
    },
    Complete {
        hash: Option<String>,
        id: String,
        document: String,
        screen: String,
        revision: i64,
        request: String,
        command: String,
        reply: Message,
        preview: Option<Preview>,
    },
}

fn selection(path: &Path, document: String, screen: String, revision: i64) -> Result<Selection> {
    if !text(&document, 256) || !text(&screen, 256) || !(0..=9007199254740991).contains(&revision) {
        return Err("Неверная ссылка на экран".into());
    }
    let mut connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let db = connection.transaction()?;
    let sql=format!("SELECT (
        SELECT CASE WHEN count(*)=1 THEN max(CASE WHEN json_type(s.value,'$.title')='text'
            THEN json_extract(s.value,'$.title') ELSE json_extract(s.value,'$.file') END) END
        FROM json_each(CAST(i.body AS TEXT),'$.package.screens') s WHERE json_extract(s.value,'$.id')=?3)
        {} {} AND i.k=?1 AND i.rev=?2", super::PERSONAL,super::visible(&db)?);
    let title: Option<String> = db
        .query_row(&sql, params![document, revision, screen], |row| row.get(0))
        .optional()?
        .flatten();
    let title = title.ok_or("Экран изменился или доступ к нему закрыт. Обновите список.")?;
    if title.encode_utf16().count() > 512 {
        return Err("Заголовок экрана слишком длинный".into());
    }
    Ok(Selection {
        document,
        screen,
        title,
        revision,
    })
}

use rusqlite::OptionalExtension;
fn authorized<'a>(items: &'a Catalog, id: &str, request: &str, command: &str) -> Result<&'a Item> {
    if !text(request, 256) {
        return Err("Неверный номер запроса".into());
    }
    let order = resolve(items, &[id.to_owned()])?;
    if order.iter().any(|p| !p.enabled) {
        return Err("Плагин или зависимость выключены".into());
    }
    let p = items.get(id).ok_or("Нет плагина")?;
    if !p.manifest.commands.iter().any(|c| c.id == command) {
        return Err("Команда не зарегистрирована".into());
    }
    Ok(p)
}

// Only an unsigned panel previously approved in this disposable registry can be replaced.
fn preview_panel(db: &Connection, dir: &Path, sandbox: bool, installed: &Item) -> Result<Item> {
    let m = &installed.manifest;
    if !sandbox || !installed.signature.is_empty() || m.panel != "selection" || dir.is_symlink() {
        return Err("Перезагрузка доступна только в тестовом профиле".into());
    }
    let file = dir.join(format!("{}.atlasplugin", m.id));
    if file.with_extension("atlasplugin.sig").try_exists()? {
        return Err("Подписанный пакет нужно обновить через менеджер".into());
    }
    let mut next = item(bounded_file(&file, MAX_PACKAGE)?, vec![], sandbox, None)?;
    let n = &next.manifest;
    if m.id != n.id
        || m.panel != n.panel
        || m.permissions != n.permissions
        || m.dependencies != n.dependencies
        || !m
            .commands
            .iter()
            .map(|c| &c.id)
            .eq(n.commands.iter().map(|c| &c.id))
        || updates::revoked(db, &next.hash)?
    {
        return Err("Изменены права, зависимости или команды. Проверьте пакет вручную.".into());
    }
    let used: i64 = db.query_row(
        "SELECT coalesce(sum(length(package)),0) FROM all_packages WHERE id<>?",
        [&m.id],
        |r| r.get(0),
    )?;
    if used > (MAX_CATALOG - next.size) as i64 {
        return Err("Превышен размер реестра".into());
    }
    next.installed = true;
    next.enabled = true;
    Ok(next)
}

// Built-in handlers have no dependencies. Verify only their own rows without scanning the catalog.
fn installed_handler(
    db: &Connection,
    id: &str,
    sandbox: bool,
    active_only: bool,
) -> Result<Option<(Package, String, bool)>> {
    let mut query = db.prepare(
        "SELECT package,signature,enabled FROM all_packages
        WHERE id=? AND typeof(package)='blob' AND length(package)<=?
         AND typeof(signature)='blob' AND length(signature)<=64 AND enabled IN (0,1)
         AND (NOT ? OR enabled=1)",
    )?;
    let mut rows = query.query(params![id, MAX_PACKAGE as i64, active_only])?;
    if let Some(row) = rows.next()?
        && let Ok((payload, hash)) = validated(
            row.get_ref(0)?.as_blob()?,
            row.get_ref(1)?.as_blob()?,
            sandbox,
            Some(db),
        )
        && payload.manifest.id == id
        && !updates::revoked(db, &hash)?
    {
        return Ok(Some((payload, hash, row.get(2)?)));
    }
    Ok(None)
}

fn handler(db: &Connection, id: &str, sandbox: bool, panel: bool) -> Result<Value> {
    if let Some((payload, hash, enabled)) = installed_handler(db, id, sandbox, panel)? {
        if !panel {
            return Ok(json!({"available":true,"enabled":enabled,"hash":hash}));
        }
        return Ok(json!({"js":payload.js,"css":payload.css,"hash":hash}));
    }
    if panel {
        return Err(if id == LIBRARY {
            "Библиотека выключена или недоступна"
        } else {
            "Холст выключен или недоступен"
        }
        .into());
    }
    // Report unavailable on a missing or damaged bundle. Catalog still exposes the error.
    let hash = updates::bundled(db, id).ok().flatten().map(|p| p.hash);
    Ok(json!({"available":hash.is_some(),"enabled":false,"hash":hash}))
}

fn disable_all(db: &Connection) -> Result<()> {
    db.execute_batch(
        "UPDATE packages SET enabled=0 WHERE enabled=1;
                      UPDATE workspace_packages SET enabled=0 WHERE enabled=1;",
    )?;
    Ok(())
}

fn package_table(db: &Connection, id: &str) -> Result<&'static str> {
    Ok(if is_section(id) || local::installed(db, id)? {
        "workspace_packages"
    } else {
        "packages"
    })
}

fn execute(db: &Connection, path: &Path, sandbox: bool, action: Action) -> Result<Value> {
    use Action::*;
    let stage = path.parent().ok_or("Нет профиля")?.join("PluginDownloads");
    match &action {
        LocalPreview { path } => return local::preview(db, Path::new(path)),
        LocalInstall { path, approval } => {
            return local::install(db, Path::new(path), approval, sandbox);
        }
        Extensions { mcp } => return local::active(db, sandbox, *mcp, None),
        Extension { id, sha256, mcp } => {
            return local::active(db, sandbox, *mcp, Some((id, sha256)));
        }
        CanvasStatus | CanvasPanel => {
            return handler(db, CANVAS, sandbox, matches!(action, CanvasPanel));
        }
        LibraryStatus | LibraryPanel => {
            return handler(db, LIBRARY, sandbox, matches!(action, LibraryPanel));
        }
        Handlers => {
            let enabled = |id| installed_handler(db, id, sandbox, true).map(|p| p.is_some());
            let mut flags = json!({"canvas":enabled(CANVAS)?, "artifacts":enabled(ARTIFACTS)?, "library":enabled(LIBRARY)?});
            if db.query_row(
                "SELECT EXISTS(SELECT 1 FROM builtins WHERE id='atlas.projects')",
                [],
                |r| r.get::<_, bool>(0),
            )? {
                let mut any = false;
                for (id, _) in SECTIONS {
                    let active = enabled(id)?;
                    any |= active;
                    flags[&id["atlas.".len()..]] = json!(active);
                }
                flags["sections"] = json!(any);
            }
            return Ok(flags);
        }
        Services => {
            let mut active = BTreeMap::new();
            for (id, _) in SERVICES {
                let name = service_name(id).ok_or("Неизвестная служба")?;
                active.insert(name, installed_handler(db, id, false, true)?.is_some());
            }
            return Ok(json!(active));
        }
        Runtime => {
            // Both views must describe the same registry transaction.
            return Ok(json!({
                "services": execute(db, path, sandbox, Services)?,
                "handlers": execute(db, path, sandbox, Handlers)?,
            }));
        }
        RefreshIndex => return updates::refresh(db, &stage),
        Channel { beta } => {
            db.execute("UPDATE release_state SET beta=?", [beta])?;
            return Ok(Value::Null);
        }
        CheckPackage { hash } => return updates::check(db, &stage, hash),
        DiscardDownloads { hashes } => return updates::discard(&stage, hashes),
        Update { approved, enable } => {
            return updates::apply(db, &stage, approved, enable, sandbox);
        }
        Rollback { id } => {
            if local::installed(db, id)? {
                return local::rollback(db, id, sandbox);
            }
            return updates::rollback(db, &stage, id, sandbox);
        }
        RemoveAll { confirm, erase } => {
            if confirm != "all" {
                return Err("Удаление всех плагинов не подтверждено".into());
            }
            return updates::remove(db, &stage, None, *erase);
        }
        _ => (),
    }
    if let Inspect {
        document,
        screen,
        revision,
    } = action
    {
        return Ok(json!(selection(path, document, screen, revision)?));
    }
    if matches!(action, DisableAll) {
        disable_all(db)?;
        return Ok(Value::Null);
    }
    let dir = path.parent().ok_or("Нет профиля")?.join("PluginCatalog");
    let installed_only = matches!(
        action,
        Prepare { .. }
            | Complete { .. }
            | ArtifactPanel
            | RememberArtifact { .. }
            | Disable { .. }
            | Remove { .. }
    );
    let (items, errors) = catalog(db, (!installed_only).then_some(dir.as_path()), sandbox)?;
    if let Disable { id } | Remove { id, .. } = &action
        && let Some(p) = items
            .values()
            .find(|p| p.enabled && p.manifest.dependencies.contains(id))
    {
        return Err(format!("Сначала выключите «{}»", p.manifest.name).into());
    }
    match action {
        Catalog => {
            let mut query = db.prepare("SELECT id FROM preferences ORDER BY id")?;
            let mut retained = Vec::new();
            for id in query.query_map([], |row| row.get::<_, String>(0))? {
                let id = id?;
                if !items.contains_key(&id) {
                    retained.push(id);
                }
            }
            Ok(
                json!({"plugins":items.values().collect::<Vec<_>>(),"locals":local::metadata(db,&items)?,"errors":errors,"sandbox":sandbox,"retained":retained,"feed":updates::summary(db,&items)?}),
            )
        }
        ArtifactPanel => {
            let p = authorized(&items, "atlas.artifacts", "open", "atlas.artifacts.open")?;
            let payload = Package::parse(&p.bytes)?;
            let last: Option<String> = db
                .query_row(
                    "SELECT last_command FROM preferences WHERE id='atlas.artifacts'",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(json!({"js":payload.js,"css":payload.css,"hash":p.hash,"last":last}))
        }
        RememberArtifact { document } => {
            authorized(&items, "atlas.artifacts", "open", "atlas.artifacts.open")?;
            if !text(&document, 4096) {
                return Err("Неверный ID документа".into());
            }
            db.execute(
                "INSERT OR REPLACE INTO preferences(id,last_command) VALUES('atlas.artifacts',?)",
                [document],
            )?;
            Ok(Value::Null)
        }
        Plan { ids } => Ok(json!(resolve(&items, &ids)?)),
        Enable {
            ids,
            approved,
            only,
        } => {
            let planned = resolve(&items, &ids)?;
            if only {
                if planned.is_empty() {
                    return Err("Пустой набор плагинов".into());
                }
                // A preset replaces the enabled set inside the caller's transaction.
                disable_all(db)?;
                // First-time migration must not turn omitted sections back on after a deliberate choice.
                for (id, pin) in SECTIONS {
                    if let Some(hash) = pin {
                        db.execute(
                            "INSERT OR IGNORE INTO builtins VALUES(?,?)",
                            params![id, hash],
                        )?;
                    }
                }
            }
            for p in planned {
                if p.enabled && !only {
                    continue;
                }
                let id = &p.manifest.id;
                if !p.enabled && approved.get(id) != Some(&p.hash) {
                    return Err("Пакет изменился. Проверьте права ещё раз.".into());
                }
                let table = package_table(db, id)?;
                db.execute(&format!("INSERT INTO {table}(id,package,signature,enabled) VALUES(?,?,?,1)
                        ON CONFLICT(id) DO UPDATE SET enabled=1,package=excluded.package,signature=excluded.signature"),
                        params![id,p.bytes,p.signature])?;
            }
            Ok(Value::Null)
        }
        Disable { id } => {
            let table = package_table(db, &id)?;
            if db.execute(&format!("UPDATE {table} SET enabled=0 WHERE id=?"), [id])? != 1 {
                return Err("Пакет не установлен".into());
            }
            Ok(Value::Null)
        }
        Remove { id, erase, confirm } => {
            if !valid_id(&id) || confirm.as_ref() != erase.then_some(&id) {
                return Err("Удаление данных не подтверждено".into());
            }
            updates::remove(db, &stage, Some(&id), erase)
        }
        Erase { id, confirm } => {
            if id != confirm || !valid_id(&id) {
                return Err("Удаление данных не подтверждено".into());
            }
            db.execute("DELETE FROM preferences WHERE id=?", [id])?;
            Ok(Value::Null)
        }
        Prepare {
            id,
            document,
            screen,
            revision,
            request,
            command,
            preview,
        } => {
            let plugin = authorized(&items, &id, &request, &command)?;
            local::allow_panel(db, plugin, &command)?;
            if plugin.manifest.panel != "selection" {
                return Err("Нет доступа к выделению".into());
            }
            let candidate = if preview {
                let next = preview_panel(db, &dir, sandbox, plugin)?;
                if next.hash == plugin.hash {
                    return Ok(Value::Null);
                }
                Some(next)
            } else {
                None
            };
            let selected = selection(path, document, screen, revision)?;
            let payload = Package::parse(&candidate.as_ref().unwrap_or(plugin).bytes)?;
            let mut response = json!({"js":payload.js,"css":payload.css,
                "hash":candidate.as_ref().unwrap_or(plugin).hash,
                "event": Message::Changed{selection:Some(selected)},
                "command": Message::Command{request,command}});
            if let Some(next) = candidate {
                response["preview"] = json!({"installed":plugin.hash,"hash":next.hash});
            }
            Ok(response)
        }
        Complete {
            hash,
            id,
            document,
            screen,
            revision,
            request,
            command,
            reply,
            preview,
        } => {
            let plugin = authorized(&items, &id, &request, &command)?;
            local::allow_panel(db, plugin, &command)?;
            if plugin.manifest.panel != "selection" {
                return Err("Нет доступа к выделению".into());
            }
            let expected = preview
                .as_ref()
                .map(|stage| &stage.hash)
                .unwrap_or(&plugin.hash);
            if hash.as_ref().is_some_and(|got| got != expected)
                || (hash.is_none() && local::installed(db, &id)?)
            {
                return Err("Код плагина сменился во время вызова".into());
            }
            let selected = selection(path, document, screen, revision)?;
            match reply {
                Message::Reply {
                    request: ref r,
                    selection: Some(ref s),
                } if r == &request && s == &selected => {
                    let mut response = json!(reply);
                    if let Some(checked) = preview {
                        let next = preview_panel(db, &dir, sandbox, plugin)?;
                        if checked.installed != plugin.hash || checked.hash != next.hash {
                            return Err("Пакет изменился во время проверки".into());
                        }
                        let table = package_table(db, &id)?;
                        db.execute(
                            &format!("UPDATE {table} SET package=? WHERE id=? AND enabled=1"),
                            params![next.bytes, id],
                        )?;
                        response["updated"] = json!(next);
                    }
                    db.execute(
                        "INSERT INTO preferences(id,last_command) VALUES(?,?)
                                ON CONFLICT(id) DO UPDATE SET last_command=excluded.last_command",
                        params![id, command],
                    )?;
                    Ok(response)
                }
                Message::Error {
                    request: ref r,
                    ref code,
                } if r == &request
                    && matches!(code.as_str(), "denied" | "unknown-command" | "stale") =>
                {
                    Ok(json!(reply))
                }
                _ => Err("Ответ не соответствует текущему выделению".into()),
            }
        }
        LocalPreview { .. }
        | LocalInstall { .. }
        | Extensions { .. }
        | Extension { .. }
        | DisableAll
        | RemoveAll { .. }
        | CanvasStatus
        | CanvasPanel
        | LibraryStatus
        | LibraryPanel
        | Handlers
        | Services
        | Runtime
        | Inspect { .. }
        | RefreshIndex
        | Channel { .. }
        | CheckPackage { .. }
        | DiscardDownloads { .. }
        | Update { .. }
        | Rollback { .. } => unreachable!(),
    }
}

fn sandbox(path: &Path) -> bool {
    if !cfg!(feature = "plugin-dev") || std::env::var("ATLAS_TESTING").as_deref() != Ok("1") {
        return false;
    }
    let Some(state) = std::env::var_os("ATLAS_STATE_DIR") else {
        return false;
    };
    let Ok(real) = fs::canonicalize(state) else {
        return false;
    };
    if !real.starts_with("/private/tmp") && !real.starts_with("/private/var/folders") {
        return false;
    }
    // Foundation and Python may return /var and /private/var for the same macOS profile.
    path.file_name() == Some("library.sqlite3".as_ref())
        && path
            .parent()
            .and_then(|dir| dir.canonicalize().ok())
            .as_ref()
            == Some(&real)
        && !linked_database(path)
}

fn linked_database(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if path.metadata().is_ok_and(|m| m.nlink() != 1) {
            return true;
        }
    }
    path.is_symlink()
}

// 0.5.3 checks every row in packages, including disabled ones, on rollback.
fn workspace_registry(db: &Connection) -> Result<()> {
    if !db.table_exists(Some("main"), "workspace_packages")? {
        db.execute_batch("CREATE TABLE workspace_packages(
            id TEXT PRIMARY KEY,package BLOB NOT NULL,signature BLOB NOT NULL,enabled INTEGER NOT NULL);
            DROP TRIGGER IF EXISTS remove_local;
            CREATE TRIGGER remove_workspace_local AFTER DELETE ON workspace_packages
            BEGIN DELETE FROM local_extensions WHERE id=OLD.id; END;
            INSERT INTO workspace_packages SELECT * FROM packages WHERE id IN (SELECT id FROM local_extensions);")?;
        for (id, _) in SECTIONS {
            db.execute(
                "INSERT INTO workspace_packages SELECT * FROM packages WHERE id=?",
                [id],
            )?;
        }
        db.execute(
            "DELETE FROM packages WHERE id IN (SELECT id FROM workspace_packages)",
            [],
        )?;
    }
    db.execute_batch(
        "CREATE TEMP VIEW IF NOT EXISTS all_packages AS
                      SELECT * FROM packages UNION ALL SELECT * FROM workspace_packages;",
    )?;
    Ok(())
}

pub fn dispatch(path: &Path) -> Result<()> {
    let mut raw = Vec::new();
    io::stdin().take(65537).read_to_end(&mut raw)?;
    if raw.len() > 65536 {
        return Err("Слишком большой запрос".into());
    }
    let action: Action = serde_json::from_slice(&raw)?;
    let dir = path.parent().ok_or("Нет профиля")?;
    fs::create_dir_all(dir)?;
    let sandbox = sandbox(path);
    let registry = dir.join(if sandbox {
        "Plugins.test.sqlite3"
    } else {
        "Plugins.sqlite3"
    });
    if linked_database(&registry) {
        return Err("Недопустимый путь к реестру".into());
    }
    let mut db = Connection::open(registry)?;
    db.execute_batch(SCHEMA)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    updates::init(&tx)?;
    let result = execute(&tx, path, sandbox, action)?;
    tx.commit()?;
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}

const SCHEMA:&str="PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS packages(id TEXT PRIMARY KEY,package BLOB NOT NULL,signature BLOB NOT NULL,enabled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS local_extensions(id TEXT PRIMARY KEY,hash TEXT NOT NULL UNIQUE,descriptor TEXT NOT NULL,prior BLOB,prior_descriptor TEXT);
CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY,last_command TEXT NOT NULL);";

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn services_require_a_native_id_only_its_permission_and_verified_bytes() {
        for (id, _) in SERVICES {
            let key = service_name(id).unwrap();
            let mut pkg = json!({"manifest":{"id":id,"name":"Service","version":"0.1.0","api":1,
                "dataVersion":1,"permissions":[format!("{key}.use")],"dependencies":[],
                "commands":[],"panel":"service"},"js":"","css":""});
            let bytes = serde_json::to_vec(&pkg).unwrap();
            assert!(Package::parse(&bytes).is_ok());
            assert!(validated(&bytes, &[], true, None).is_err());
            pkg["manifest"]["permissions"] = json!(["selection.read"]);
            assert!(Package::parse(&serde_json::to_vec(&pkg).unwrap()).is_err());
            pkg["manifest"]["id"] = json!("atlas.unlisted");
            pkg["manifest"]["permissions"] = json!(["unlisted.use"]);
            assert!(Package::parse(&serde_json::to_vec(&pkg).unwrap()).is_err());
        }
    }

    #[test]
    fn signed_package_is_bound_to_publisher_and_bytes() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let public: String = key
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let signature = key.sign(b"example").to_bytes();
        assert!(verify(b"example", &signature, false, Some(&public)).is_ok());
        assert!(verify(b"changed", &signature, false, Some(&public)).is_err());
        assert!(verify(b"example", &signature, false, None).is_err());
        assert!(verify(b"example", &[], false, Some(&public)).is_err());
        assert!(verify(b"example", &[], true, None).is_ok());
    }

    #[test]
    fn dependencies_permissions_and_conflicts() -> Result<()> {
        let mut pkg = json!({"manifest":{"id":"a.panel","name":"Panel","version":"0.1.0","api":1,
          "dataVersion":1,"permissions":["selection.read"],"dependencies":["a.base"],
          "commands":[{"id":"a.open","title":"Open"}],"panel":"selection"},"js":"1","css":""});
        let parse = |v: &Value| item(v.to_string().into_bytes(), vec![], true, None);
        let roots = ["a.panel".to_string()];
        let mut items = Catalog::from([(roots[0].clone(), parse(&pkg)?)]);
        assert!(resolve(&items, &roots).is_err());
        pkg["manifest"]["id"] = json!("a.base");
        let base = "a.base".to_string();
        items.insert(base.clone(), parse(&pkg)?);
        assert!(
            resolve(&items, &roots)
                .err()
                .unwrap()
                .to_string()
                .contains("Цикл")
        );
        pkg["manifest"]["dependencies"] = json!([]);
        items.insert(base.clone(), parse(&pkg)?);
        assert!(
            resolve(&items, &roots)
                .err()
                .unwrap()
                .to_string()
                .contains("Конфликт")
        );
        pkg["manifest"]["commands"] = json!([]);
        items.insert(base.clone(), parse(&pkg)?);
        assert_eq!(resolve(&items, &roots)?[0].manifest.id, base);
        pkg["manifest"]["permissions"] = json!(["selection.read", "document.read"]);
        assert!(parse(&pkg).is_err());
        Ok(())
    }
}
