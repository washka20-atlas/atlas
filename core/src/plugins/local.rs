//! Explicit local installs. Unsigned code never supplies a built-in or a service.
use super::*;

const LIMIT: u64 = 64 * 1024;
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Editor {
    extension: String,
    language: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Description {
    api: u32,
    id: String,
    sha256: String,
    actions: Vec<Operation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    editor: Option<Editor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grants: Option<Grants>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Grants {
    #[serde(skip_serializing_if = "Option::is_none")]
    handle: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invoke: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emit: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    on: Option<Vec<String>>,
}

impl Grants {
    fn validate(&self, d: &Description) -> Result<()> {
        let lists = [&self.handle, &self.invoke, &self.emit, &self.on];
        if lists.iter().all(|l| l.is_none()) || !d.actions.iter().any(|a| a.result == "selection") {
            return Err("Для обмена нужна панель и явный список разрешений".into());
        }
        for entries in lists.into_iter().flatten() {
            if !(1..=64).contains(&entries.len())
                || entries.iter().collect::<BTreeSet<_>>().len() != entries.len()
                || entries
                    .iter()
                    .any(|name| !valid_id(name) || name.starts_with("atlas."))
            {
                return Err("Неверные разрешения обмена".into());
            }
        }
        for command in self.handle.iter().flatten() {
            if !d
                .actions
                .iter()
                .any(|a| a.command == *command && a.result == "selection")
            {
                return Err("Нет такой команды панели".into());
            }
        }
        for event in self.emit.iter().flatten() {
            if event.rsplit_once('.').map(|s| s.0) != Some(d.id.as_str()) {
                return Err("Нельзя публиковать события другого модуля".into());
            }
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    command: String,
    input: String,
    result: String,
    permissions: Vec<String>,
    errors: Vec<String>,
    effect: String,
    background: bool,
    places: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

impl Operation {
    fn valid(&self) -> bool {
        if self.errors != ["denied", "stale", "unavailable", "failed"] {
            return false;
        }
        let manual = !self.background && self.reason.as_ref().is_some_and(|s| text(s, 256));
        let read = self.input == "selection"
            && self.permissions == ["selection.read"]
            && self.effect == "read";
        match self.result.as_str() {
            "text" => {
                read && self.background
                    && self.reason.is_none()
                    && (1..=2).contains(&self.places.len())
                    && self
                        .places
                        .iter()
                        .all(|s| matches!(s.as_str(), "selection" | "palette"))
                    && (self.places.len() == 1 || self.places[0] != self.places[1])
            }
            "selection" => read && manual && self.places == ["panel"],
            "document" => {
                manual
                    && self.input == "document"
                    && self.effect == "write"
                    && self.permissions == ["document.read", "document.write"]
                    && self.places == ["editor"]
            }
            _ => false,
        }
    }
}

impl Description {
    fn validate(&self, m: &Manifest, hash: &str) -> Result<()> {
        let mut ids = BTreeSet::new();
        if self.api != 1
            || self.id != m.id
            || self.sha256 != hash
            || self.actions.len() != m.commands.len()
            || self.actions.iter().any(|a| {
                !a.valid()
                    || a.command.rsplit_once('.').map(|c| c.0) != Some(m.id.as_str())
                    || !ids.insert(&a.command)
            })
            || m.commands.iter().any(|c| !ids.contains(&c.id))
            || self.actions.iter().any(|a| a.result == "document") != self.editor.is_some()
        {
            return Err("Описание действий не соответствует пакету или правам".into());
        }
        if let Some(grants) = &self.grants {
            grants.validate(self)?;
        }
        if let Some(editor) = &self.editor {
            let e = &editor.extension;
            if editor.language != "text"
                || e.len() > 32
                || !e.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                || !e
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            {
                return Err("Неподдерживаемый тип документа".into());
            }
        }
        Ok(())
    }
}

pub(super) fn eligible(m: &Manifest) -> bool {
    m.panel == "selection"
        && m.permissions == ["selection.read"]
        && !m.id.starts_with("atlas.")
        && !m.commands.iter().any(|c| c.id.starts_with("atlas."))
}

pub(super) fn pin(db: &Connection, hash: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM local_extensions WHERE hash=?",
            [hash],
            |r| r.get(0),
        )
        .optional()?)
}

pub(super) fn installed(db: &Connection, id: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_extensions WHERE id=?)",
        [id],
        |r| r.get(0),
    )?)
}

pub(super) fn allow_panel(db: &Connection, plugin: &Item, command: &str) -> Result<()> {
    let raw: Option<String> = db
        .query_row(
            "SELECT descriptor FROM local_extensions WHERE id=?",
            [&plugin.manifest.id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(raw) = raw
        && let Some(d) = serde_json::from_str::<Option<Description>>(&raw)?
    {
        d.validate(&plugin.manifest, &plugin.hash)?;
        if !d
            .actions
            .iter()
            .any(|a| a.command == command && a.result == "selection")
        {
            return Err("Эта команда не может получать данные панели".into());
        }
    }
    Ok(())
}

struct Candidate {
    raw: Vec<u8>,
    package: Package,
    hash: String,
    descriptor: Option<Description>,
    approval: String,
}

fn read(db: &Connection, path: &Path) -> Result<Candidate> {
    if !path.is_absolute() || path.extension() != Some("atlasplugin".as_ref()) {
        return Err("Выберите пакет .atlasplugin".into());
    }
    let raw = bounded_file(path, MAX_PACKAGE)?;
    let package = Package::parse(&raw)?;
    let m = &package.manifest;
    if !eligible(m) {
        return Err("Выберите сторонний пакет без системных полномочий".into());
    }
    let old=db.query_row("SELECT coalesce(l.hash,''),p.enabled,coalesce(l.descriptor,'') FROM all_packages p LEFT JOIN local_extensions l USING(id) WHERE p.id=?",
        [&m.id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?,r.get::<_,String>(2)?))).optional()?;
    if old.as_ref().is_some_and(|v| v.0.is_empty()) {
        return Err("Конфликт с уже установленным пакетом".into());
    }
    let hash = format!("{:x}", Sha256::digest(&raw));
    if updates::revoked(db, &hash)? {
        return Err("Пакет отозван".into());
    }
    let sidecar = path.with_extension("mcp.json");
    let info = if sidecar.try_exists()? || sidecar.is_symlink() {
        bounded_file(&sidecar, LIMIT)?
    } else {
        Vec::new()
    };
    let descriptor = if info.is_empty() && !sidecar.try_exists()? {
        None
    } else {
        let desc: Description = serde_json::from_slice(&info)?;
        desc.validate(m, &hash)?;
        Some(desc)
    };
    // Bind approval to both files and to the exact version the user is replacing.
    let mut digest = Sha256::new();
    digest.update(&hash);
    digest.update(Sha256::digest(&info));
    digest.update(serde_json::to_vec(&old)?);
    let approval = format!("{:x}", digest.finalize());
    Ok(Candidate {
        raw,
        package,
        hash,
        descriptor,
        approval,
    })
}

pub(super) fn preview(db: &Connection, path: &Path) -> Result<Value> {
    let c = read(db, path)?;
    Ok(
        json!({"manifest":c.package.manifest,"approval":c.approval,"sha256":c.hash,
        "descriptor":c.descriptor,"js":c.package.js,"css":c.package.css}),
    )
}

pub(super) fn install(
    db: &Connection,
    path: &Path,
    approval: &str,
    sandbox: bool,
) -> Result<Value> {
    let c = read(db, path)?;
    if c.approval != approval {
        return Err("Пакет изменился после проверки. Выберите его заново.".into());
    }
    let id = c.package.manifest.id;
    let desc = serde_json::to_string(&c.descriptor)?;
    db.execute(
        "INSERT INTO local_extensions(id,hash,descriptor) VALUES(?1,?2,?3)
        ON CONFLICT(id) DO UPDATE SET prior=(SELECT package FROM workspace_packages WHERE id=?1),
        prior_descriptor=descriptor,descriptor=excluded.descriptor,hash=excluded.hash
        WHERE hash!=excluded.hash OR descriptor!=excluded.descriptor",
        params![id, c.hash, desc],
    )?;
    db.execute(
        "INSERT INTO workspace_packages(id,package,signature,enabled) VALUES(?,?,x'',1)
        ON CONFLICT(id) DO UPDATE SET package=excluded.package,signature=x'',enabled=1",
        params![id, c.raw],
    )?;
    updates::validate_set(db, sandbox, &[id])?;
    Ok(Value::Null)
}

pub(super) fn rollback(db: &Connection, id: &str, sandbox: bool) -> Result<Value> {
    let (raw, desc): (Vec<u8>, String) = db
        .query_row(
            "SELECT prior,prior_descriptor FROM local_extensions WHERE id=? AND prior IS NOT NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or("Нет предыдущей версии")?;
    let m = Package::parse(&raw)?.manifest;
    let hash = format!("{:x}", Sha256::digest(&raw));
    if !eligible(&m) || m.id != id || updates::revoked(db, &hash)? {
        return Err("Версия недоступна".into());
    }
    if let Some(d) = serde_json::from_str::<Option<Description>>(&desc)? {
        d.validate(&m, &hash)?;
    }
    db.execute("UPDATE local_extensions SET hash=?,descriptor=?,prior=NULL,prior_descriptor=NULL WHERE id=?",params![hash,desc,id])?;
    db.execute(
        "UPDATE workspace_packages SET package=? WHERE id=?",
        params![raw, id],
    )?;
    updates::validate_set(db, sandbox, &[m.id])?;
    Ok(Value::Null)
}

pub(super) fn metadata(db: &Connection, items: &Catalog) -> Result<BTreeMap<String, Value>> {
    let mut locals = BTreeMap::new();
    let mut q = db.prepare("SELECT id,hash,descriptor,prior IS NOT NULL FROM local_extensions")?;
    let mut rows = q.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let Some(p) = items.get(&id) else {
            continue;
        };
        let hash: String = row.get(1)?;
        if p.hash != hash || !p.installed || !eligible(&p.manifest) {
            continue;
        }
        let Ok(d) = serde_json::from_str::<Option<Description>>(row.get_ref(2)?.as_str()?) else {
            continue;
        };
        if d.as_ref()
            .is_some_and(|v| v.validate(&p.manifest, &hash).is_err())
        {
            continue;
        }
        locals.insert(
            id,
            json!({"descriptor":d,"canRollback":row.get::<_,bool>(3)?}),
        );
    }
    Ok(locals)
}

pub(super) fn active(
    db: &Connection,
    sandbox: bool,
    mcp: bool,
    request: Option<(&str, &str)>,
) -> Result<Value> {
    if mcp && installed_handler(db, "atlas.tools", false, true)?.is_none() {
        return Err("Инструменты выключены".into());
    }
    let (items, _) = catalog(db, None, sandbox)?;
    let mut result = Vec::new();
    for (id, info) in metadata(db, &items)? {
        let p = &items[&id];
        let descriptor = &info["descriptor"];
        if !p.enabled
            || !resolve(&items, std::slice::from_ref(&id))
                .is_ok_and(|deps| deps.iter().all(|p| p.enabled))
            || (mcp
                && request.is_some()
                && !descriptor["actions"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|a| a["background"] == true)))
        {
            continue;
        }
        let mut record =
            json!({"id":id,"manifest":p.manifest,"descriptor":descriptor,"sha256":p.hash});
        if let Some((wanted, hash)) = request {
            if wanted != id || hash != p.hash {
                continue;
            }
            let package = Package::parse(&p.bytes)?;
            record["js"] = Value::String(package.js);
            record["css"] = Value::String(package.css);
            return Ok(record);
        }
        if !descriptor.is_null() {
            result.push(record);
        }
    }
    if request.is_some() {
        return Err("Плагин выключен или обновлён".into());
    }
    Ok(Value::Array(result))
}
