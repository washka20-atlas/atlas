use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Release {
    manifest: Manifest,
    channel: String,
    size: usize,
    sha256: String,
    min_app: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    schema: u32,
    sequence: i64,
    expires: i64,
    packages: Vec<Release>,
    revoked: Vec<String>,
}

fn now() -> Result<i64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64)
}
fn version(v: &str) -> Result<[u32; 3]> {
    let bad = "Неверная версия";
    let parts: Vec<_> = v
        .split('.')
        .map(str::parse::<u32>)
        .collect::<std::result::Result<_, _>>()?;
    let nums: [u32; 3] = parts.try_into().map_err(|_| bad)?;
    if nums.map(|i| i.to_string()).join(".") != v {
        return Err(bad.into());
    }
    Ok(nums)
}
fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
pub(super) fn revoked(db: &Connection, hash: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM revoked WHERE hash=?)",
        [hash],
        |r| r.get(0),
    )?)
}
fn recorded(db: &Connection, id: &str, hash: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM builtins WHERE id=? AND hash=?)",
        [id, hash],
        |r| r.get(0),
    )?)
}

// Only registry rows previously shipped by v0.5.0 (build 20), never files from PluginCatalog.
pub(super) fn legacy_pin(db: &Connection, hash: &str) -> Result<Option<&'static str>> {
    let id = match hash {
        "8f30c0b2076dcbe949404700f9041cd42e65c6f5662eeaa9985d64a41a9ae301" => ARTIFACTS,
        "b33b50444294f26001dba31e6086e9d81e1882fa182759ac39b3a684f2607b9e" => "atlas.assistants",
        "82b04b6a6b6eadac10432eb7d651644ba36e02c2818f9b9eafbd1f57ca010781" => "atlas.backups",
        "d26062decee35e3e5899b6998f9865def86bdbee8c3228a873283f77e6a9452a" => CANVAS,
        "6ca5af79535b7669bff0e1cc67e4eafd6ccfb754aea6355aee60b91722c7a184" => "atlas.diagnostics",
        "58c210e81ed974127c62b939527a5c957776fb39a1b223690d924eccb1d8f6e4" => "atlas.discussions",
        "7e48fd5a1823611a720d5c89920e5970c8c7bfc00347c710bb726aa2b3aa17d7" => "atlas.lessons",
        "5809b60e66a6b64911c9581fc2ec602073a06e1e8e3d99b25b251fa8b55e2d46" => LIBRARY,
        "1875a5662f4719e3052852dd147e5b6cfb745c6e5b78daf698cdc314c4802222" => "atlas.notifications",
        "587f68d4125b8734a7a6e4550f03fd213e7e81b170c2dfe5ef1dd206f761985c" => "atlas.tasks",
        "9131ea5d548d0ac5f4d4f2d02188b127206abdf5f7628884dba4c50da35c1fc8" => "atlas.team",
        "55ccc9ad1c9ade400a50a2565c660dcae465ded95d18b267d071ed1015a73bfc" => "atlas.tools",
        _ => return Ok(None),
    };
    Ok(recorded(db, id, hash)?.then_some(id))
}

pub(super) fn bundled(db: &Connection, id: &str) -> Result<Option<Item>> {
    let Some(hash) = builtin_hash(id) else {
        return Ok(None);
    };
    if revoked(db, hash)? {
        return Ok(None);
    }
    let mut path =
        std::env::current_exe()?.with_file_name(format!("../Resources/{id}.atlasplugin"));
    if is_section(id)
        && let Some(registry) = db.path()
    {
        let database = Path::new(registry).with_file_name("library.sqlite3");
        if let Some(store) = crate::components::Store::from_bundle(&database)? {
            path = store
                .path("desktop")?
                .join(format!("Resources/{id}.atlasplugin"));
            if !path.try_exists()? {
                return Ok(None);
            }
        }
    }
    let p = item(bounded_file(&path, MAX_PACKAGE)?, vec![], false, None)?;
    if p.hash != hash || p.manifest.id != id {
        return Err(format!("Повреждён встроенный плагин {id}").into());
    }
    Ok(Some(p))
}
pub(super) fn init(db: &Connection) -> Result<()> {
    workspace_registry(db)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS release_state(
        id INTEGER PRIMARY KEY CHECK(id=1),seq INTEGER NOT NULL DEFAULT 0,body BLOB,sig BLOB,
        checked INTEGER NOT NULL DEFAULT 0,beta INTEGER NOT NULL DEFAULT 0,seeded INTEGER NOT NULL DEFAULT 0);
        INSERT OR IGNORE INTO release_state(id) VALUES(1);
        CREATE TABLE IF NOT EXISTS revoked(hash TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS builtins(id TEXT PRIMARY KEY,hash TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS previous_packages(id TEXT PRIMARY KEY,package BLOB,signature BLOB);")?;
    for (id, hash) in builtins() {
        if is_section(id)
            && !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM packages WHERE id=? AND enabled=1)",
                [LIBRARY],
                |r| r.get::<_, bool>(0),
            )?
        {
            continue;
        }
        if let Some(hash) = hash
            && !recorded(db, id, hash)?
            && let Ok(Some(p)) = bundled(db, id)
        {
            migrate_builtin(db, &p.manifest.id, hash, &p.bytes)?;
        }
    }
    Ok(())
}
fn migrate_builtin(db: &Connection, id: &str, hash: &str, bytes: &[u8]) -> Result<()> {
    let table = package_table(db, id)?;
    // Older builds used one global seed flag for Artifacts. Each additional plugin is independent.
    db.execute(
        &format!(
            "INSERT OR IGNORE INTO {table} SELECT ?1,?2,x'',1 FROM release_state
         WHERE (seeded=0 OR ?1<>?3) AND NOT EXISTS(SELECT 1 FROM builtins WHERE id=?1)"
        ),
        params![id, bytes, ARTIFACTS],
    )?;
    // A package installed by the independent feed has its own signature.
    db.execute(
        &format!("UPDATE {table} SET package=? WHERE id=? AND length(signature)=0"),
        params![bytes, id],
    )?;
    db.execute(
        "UPDATE previous_packages SET package=? WHERE id=? AND length(signature)=0",
        params![bytes, id],
    )?;
    db.execute(
        "INSERT OR REPLACE INTO builtins VALUES(?,?)",
        params![id, hash],
    )?;
    if id == ARTIFACTS {
        db.execute("UPDATE release_state SET seeded=1", [])?;
    }
    Ok(())
}

#[test]
fn rollback_registry_keeps_legacy_packages_and_workspace_choices_separate() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(SCHEMA)?;
    db.execute_batch("CREATE TRIGGER remove_local AFTER DELETE ON packages
                      BEGIN DELETE FROM local_extensions WHERE id=OLD.id; END;
                      INSERT INTO packages VALUES ('atlas.tasks',x'01',x'02',0),
                        ('atlas.projects',x'03',x'',1), ('dev.example',x'04',x'',0);
                      INSERT INTO local_extensions VALUES ('dev.example','hash','null',x'05','null');")?;
    let tx = db.transaction()?;
    init(&tx)?;
    tx.commit()?;
    let count = |sql| db.query_row(sql, [], |r| r.get::<_, i64>(0));
    assert_eq!(count("SELECT count(*) FROM packages")?, 1);
    assert_eq!(
        count(
            "SELECT count(*) FROM packages WHERE id='atlas.tasks' AND enabled=0 AND signature=x'02'"
        )?,
        1
    );
    assert_eq!(count("SELECT count(*) FROM all_packages")?, 3);
    assert_eq!(
        count("SELECT count(*) FROM all_packages WHERE enabled=1 AND id='atlas.projects'")?,
        1
    );
    assert_eq!(
        count("SELECT count(*) FROM local_extensions WHERE prior=x'05'")?,
        1
    );
    disable_all(&db)?;
    assert_eq!(
        count("SELECT count(*) FROM all_packages WHERE enabled=1")?,
        0
    );
    migrate_builtin(&db, "atlas.projects", "first", b"first")?;
    assert_eq!(
        count("SELECT count(*) FROM workspace_packages WHERE enabled=0")?,
        2
    );
    db.execute("DELETE FROM workspace_packages", [])?;
    assert!(!local::installed(&db, "dev.example")?);
    init(&db)?;
    migrate_builtin(&db, "atlas.projects", "second", b"second")?;
    assert_eq!(count("SELECT count(*) FROM all_packages")?, 1);
    Ok(())
}

#[test]
fn bundled_upgrade_preserves_choice_and_published_versions() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(SCHEMA)?;
    init(&db)?;
    let put = |hash: &str| migrate_builtin(&db, "atlas.artifacts", hash, hash.as_bytes());
    let get = || {
        db.query_row("SELECT package,enabled FROM packages", [], |row| {
            Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, bool>(1)?))
        })
        .optional()
    };
    put("a")?;
    put("b")?;
    assert_eq!(get()?, Some((b"b".to_vec(), true)));
    db.execute("UPDATE packages SET enabled=0", [])?;
    put("a")?;
    assert_eq!(get()?, Some((b"a".to_vec(), false)));
    db.execute("UPDATE packages SET signature=x'01'", [])?;
    put("b")?;
    assert_eq!(get()?, Some((b"a".to_vec(), false)));
    db.execute("DELETE FROM packages", [])?;
    put("a")?;
    assert_eq!(get()?, None);
    Ok(())
}
#[test]
fn legacy_seed_does_not_change_canvas_choice() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(SCHEMA)?;
    init(&db)?;
    db.execute_batch(
        "DELETE FROM packages; DELETE FROM builtins; UPDATE release_state SET seeded=1;",
    )?;
    migrate_builtin(&db, ARTIFACTS, "old", b"old")?;
    migrate_builtin(&db, CANVAS, "a", b"a")?;
    let enabled = |id: &str| {
        db.query_row("SELECT enabled FROM packages WHERE id=?", [id], |r| {
            r.get::<_, bool>(0)
        })
        .optional()
    };
    assert_eq!(enabled(ARTIFACTS)?, None);
    assert_eq!(enabled(CANVAS)?, Some(true));
    db.execute("UPDATE packages SET enabled=0 WHERE id=?", [CANVAS])?;
    migrate_builtin(&db, CANVAS, "b", b"b")?;
    assert_eq!(enabled(CANVAS)?, Some(false));
    db.execute("DELETE FROM packages WHERE id=?", [CANVAS])?;
    migrate_builtin(&db, CANVAS, "a", b"a")?;
    assert_eq!(enabled(CANVAS)?, None);
    Ok(())
}

#[test]
fn existing_profiles_keep_library_removal_and_disabled_handlers() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(SCHEMA)?;
    init(&db)?;
    db.execute_batch(
        "DELETE FROM packages; DELETE FROM builtins; UPDATE release_state SET seeded=1;",
    )?;
    migrate_builtin(&db, CANVAS, "c1", b"canvas")?;
    db.execute("UPDATE packages SET enabled=0 WHERE id=?", [CANVAS])?;
    let enabled = |id: &str| {
        db.query_row("SELECT enabled FROM packages WHERE id=?", [id], |r| {
            r.get::<_, bool>(0)
        })
        .optional()
    };
    migrate_builtin(&db, LIBRARY, "l1", b"library")?;
    assert_eq!(enabled(CANVAS)?, Some(false));
    assert_eq!(enabled(LIBRARY)?, Some(true));
    db.execute("UPDATE packages SET enabled=0 WHERE id=?", [LIBRARY])?;
    migrate_builtin(&db, LIBRARY, "l2", b"library 2")?;
    assert_eq!(enabled(LIBRARY)?, Some(false));
    db.execute("DELETE FROM packages WHERE id=?", [LIBRARY])?;
    migrate_builtin(&db, LIBRARY, "l1", b"library")?;
    assert_eq!(enabled(LIBRARY)?, None);
    Ok(())
}

fn decode(bytes: &[u8], sig: &[u8]) -> Result<Index> {
    verify(bytes, sig, false, option_env!("ATLAS_CATALOG_PUBLIC_KEY"))?;
    let index: Index = serde_json::from_slice(bytes)?;
    if index.schema != 1
        || index.sequence <= 0
        || index.packages.len() > MAX_ITEMS
        || index.revoked.iter().any(|h| !digest(h))
    {
        return Err("Неверный индекс".into());
    }
    let mut ids = BTreeSet::new();
    for p in &index.packages {
        version(&p.min_app)?;
        version(&p.manifest.version)?;
        if is_section(&p.manifest.id)
            || (p.manifest.id != "atlas.selection"
                && !builtins().any(|(id, _)| id == p.manifest.id))
            || !matches!(p.channel.as_str(), "stable" | "beta")
            || !ids.insert((&p.manifest.id, &p.channel))
            || !digest(&p.sha256)
            || p.size == 0
            || p.size > MAX_PACKAGE as usize
            || !text(&p.manifest.name, 80)
            || p.manifest.permissions.iter().any(|s| !valid_id(s))
        {
            return Err("Недопустимый выпуск или повтор ID".into());
        }
    }
    Ok(index)
}
fn current(db: &Connection) -> Result<Option<Index>> {
    let (body, sig): (Option<Vec<u8>>, Option<Vec<u8>>) =
        db.query_row("SELECT body,sig FROM release_state", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    body.map(|b| decode(&b, &sig.unwrap_or_default()))
        .transpose()
}
fn stage_file(dir: &Path, name: &str, limit: u64) -> Result<Vec<u8>> {
    if dir.is_symlink() {
        return Err("Недопустимая папка загрузки".into());
    }
    bounded_file(&dir.join(name), limit)
}

fn discard_download(dir: &Path, hash: &str) -> Result<()> {
    if !digest(hash) || dir.is_symlink() {
        return Err("Недопустимый путь загрузки".into());
    }
    for suffix in [".atlasplugin.sig", ".atlasplugin"] {
        let file = dir.join(format!("{hash}{suffix}"));
        match file.symlink_metadata() {
            Ok(meta) if meta.is_file() => fs::remove_file(file)?,
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

pub(super) fn discard(dir: &Path, hashes: &[String]) -> Result<Value> {
    if hashes.len() > MAX_ITEMS || hashes.iter().any(|hash| !digest(hash)) {
        return Err("Неверный список загрузок".into());
    }
    for hash in hashes {
        discard_download(dir, hash)?;
    }
    Ok(Value::Null)
}

fn purge_downloads(db: &Connection, dir: &Path, id: Option<&str>) -> Result<()> {
    if dir.is_symlink() || !dir.try_exists()? {
        return Ok(());
    }
    // A partial download or orphan signature has no manifest. Only known hashes identify its owner.
    let mut hashes = BTreeSet::new();
    if let Ok(Some(index)) = current(db) {
        for r in index.packages {
            if id.is_none_or(|id| id == r.manifest.id) {
                hashes.insert(r.sha256);
            }
        }
    }
    let mut query = db.prepare(
        "SELECT package FROM all_packages WHERE ?1 IS NULL OR id=?1
         UNION ALL SELECT package FROM previous_packages WHERE ?1 IS NULL OR id=?1",
    )?;
    let mut rows = query.query([id])?;
    while let Some(row) = rows.next()? {
        if let Ok(bytes) = row.get_ref(0)?.as_blob()
            && let Ok(p) = Package::parse(bytes)
            && id.is_none_or(|id| id == p.manifest.id)
        {
            hashes.insert(format!("{:x}", Sha256::digest(bytes)));
        }
    }
    // Old releases may no longer be listed in either the index or the registry.
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(hash) = name.to_str().and_then(|n| n.strip_suffix(".atlasplugin")) else {
            continue;
        };
        if !digest(hash) || !entry.file_type()?.is_file() || entry.metadata()?.len() > MAX_PACKAGE {
            continue;
        }
        let bytes = bounded_file(&entry.path(), MAX_PACKAGE)?;
        if let Ok(p) = Package::parse(&bytes) {
            if id.is_none_or(|id| id == p.manifest.id)
                && format!("{:x}", Sha256::digest(&bytes)) == hash
            {
                hashes.insert(hash.to_owned());
            } else {
                hashes.remove(hash);
            }
        }
    }
    for hash in hashes {
        discard_download(dir, &hash)?;
    }
    Ok(())
}

pub(super) fn remove(db: &Connection, dir: &Path, id: Option<&str>, erase: bool) -> Result<Value> {
    if let Some(id) = id
        && !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM all_packages WHERE id=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err("Пакет не установлен".into());
    }
    purge_downloads(db, dir, id)?;
    db.execute("DELETE FROM packages WHERE ?1 IS NULL OR id=?1", [id])?;
    db.execute(
        "DELETE FROM workspace_packages WHERE ?1 IS NULL OR id=?1",
        [id],
    )?;
    db.execute(
        "DELETE FROM previous_packages WHERE ?1 IS NULL OR id=?1",
        [id],
    )?;
    if erase {
        db.execute("DELETE FROM preferences WHERE ?1 IS NULL OR id=?1", [id])?;
    }
    Ok(Value::Null)
}

pub(super) fn refresh(db: &Connection, dir: &Path) -> Result<Value> {
    let bytes = stage_file(dir, "index.json", 1024 * 1024)?;
    let sig = stage_file(dir, "index.json.sig", 64)?;
    let index = decode(&bytes, &sig)?;
    let (seq, same): (i64, bool) =
        db.query_row("SELECT seq,body IS ? FROM release_state", [&bytes], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    if index.expires <= now()? || index.sequence < seq || (index.sequence == seq && !same) {
        return Err("Индекс устарел или изменён без смены номера".into());
    }
    for hash in &index.revoked {
        db.execute("INSERT OR IGNORE INTO revoked VALUES(?)", [hash])?;
    }
    db.execute(
        "UPDATE release_state SET seq=?,body=?,sig=?,checked=?",
        params![index.sequence, bytes, sig, now()?],
    )?;
    let mut stopped = Vec::new();
    let mut query = db.prepare("SELECT id,package FROM all_packages")?;
    for row in query.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
    })? {
        let (id, raw) = row?;
        if revoked(db, &format!("{:x}", Sha256::digest(&raw)))? {
            stopped.push(id)
        }
    }
    for id in &stopped {
        if restore(db, id, false).is_err() {
            db.execute("DELETE FROM packages WHERE id=?", [id])?;
            db.execute("DELETE FROM workspace_packages WHERE id=?", [id])?;
            db.execute("DELETE FROM previous_packages WHERE id=?", [id])?;
        }
    }
    // A read-only download directory must never prevent revocation.
    for hash in &index.revoked {
        if let Err(e) = discard_download(dir, hash) {
            eprintln!("Не удалось удалить отозванный пакет {hash}: {e}");
        }
    }
    Ok(json!(stopped))
}
fn compatible(r: &Release) -> Result<bool> {
    let m = &r.manifest;
    Ok(version(&r.min_app)? <= version(env!("CARGO_PKG_VERSION"))? && m.validate().is_ok())
}
fn candidates(db: &Connection, index: Index, beta: bool) -> Result<Vec<Release>> {
    let mut packages: BTreeMap<String, Release> = BTreeMap::new();
    for p in index.packages {
        if (p.channel == "beta" && !beta) || revoked(db, &p.sha256)? {
            continue;
        }
        let id = p.manifest.id.clone();
        if let Some(old) = packages.get(&id)
            && version(&old.manifest.version)? >= version(&p.manifest.version)?
        {
            continue;
        }
        packages.insert(id, p);
    }
    Ok(packages.into_values().collect())
}
fn beta(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT beta FROM release_state", [], |r| r.get(0))?)
}
pub(super) fn summary(db: &Connection, items: &Catalog) -> Result<Value> {
    let checked: i64 = db.query_row("SELECT checked FROM release_state", [], |r| r.get(0))?;
    let channel = beta(db)?;
    let mut releases = vec![];
    let mut expired = false;
    let cached = current(db);
    if let Ok(Some(index)) = cached.as_ref() {
        expired = index.expires <= now()?;
    }
    let invalid = cached.is_err();
    if let Ok(Some(index)) = cached {
        for r in candidates(db, index, channel)? {
            if local::installed(db, &r.manifest.id)? {
                continue;
            }
            let installed = items.get(&r.manifest.id).filter(|p| p.installed);
            if let Some(p) = installed
                && version(&p.manifest.version)? >= version(&r.manifest.version)?
            {
                continue;
            }
            releases.push(json!({"release":r,"compatible":compatible(&r)? && !expired,"installed":installed.is_some()}));
        }
    }
    let mut rollback = vec![];
    for row in db
        .prepare("SELECT id,package,signature FROM previous_packages")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Vec<u8>>(1)?,
                r.get::<_, Vec<u8>>(2)?,
            ))
        })?
    {
        let (id, bytes, sig) = row?;
        if let Ok(p) = item(bytes, sig, false, Some(db))
            && p.manifest.id == id
            && items.get(&id).is_some_and(|p| p.installed)
            && !revoked(db, &p.hash)?
        {
            rollback.push(id)
        }
    }
    Ok(
        json!({"checked":checked,"beta":channel,"expired":expired,"invalid":invalid,"releases":releases,"rollback":rollback,
        "configured":option_env!("ATLAS_CATALOG_PUBLIC_KEY").is_some() && option_env!("ATLAS_PLUGIN_PUBLIC_KEY").is_some()}),
    )
}
fn download(db: &Connection, dir: &Path, hash: &str) -> Result<Item> {
    let index = current(db)?.ok_or("Нет проверенного каталога")?;
    if index.expires <= now()? {
        return Err("Истёк срок действия каталога".into());
    }
    let r = candidates(db, index, beta(db)?)?
        .into_iter()
        .find(|r| r.sha256 == hash)
        .ok_or("Выпуск недоступен")?;
    if !compatible(&r)? {
        return Err("Обновите приложение".into());
    }
    let bytes = stage_file(dir, &format!("{hash}.atlasplugin"), r.size as u64)?;
    let sig = stage_file(dir, &format!("{hash}.atlasplugin.sig"), 64)?;
    if sig.len() != 64 {
        return Err("Нет подписи издателя".into());
    }
    let p = item(bytes, sig, false, None)?;
    if p.hash != hash || p.size != r.size || p.manifest != r.manifest {
        return Err("Пакет отличается от индекса".into());
    }
    Ok(p)
}
pub(super) fn check(db: &Connection, dir: &Path, hash: &str) -> Result<Value> {
    let p = download(db, dir, hash)?;
    Ok(serde_json::from_slice(&p.bytes)?)
}
pub(super) fn validate_set(db: &Connection, sandbox: bool, ids: &[String]) -> Result<()> {
    let mut all = Catalog::new();
    let mut bytes = 0;
    for entry in db
        .prepare("SELECT id,package,signature,enabled FROM all_packages")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Vec<u8>>(1)?,
                r.get::<_, Vec<u8>>(2)?,
                r.get::<_, bool>(3)?,
            ))
        })?
    {
        let (id, data, sig, on) = entry?;
        bytes += data.len();
        if bytes > MAX_CATALOG || all.len() >= MAX_ITEMS {
            return Err("Недостаточно места в реестре".into());
        }
        let mut p = item(data, sig, sandbox, Some(db))?;
        if id != p.manifest.id || revoked(db, &p.hash)? {
            return Err("Пакет недоступен".into());
        }
        p.enabled = on;
        all.insert(id, p);
    }
    for (id, p) in &all {
        if (p.enabled || ids.contains(id))
            && resolve(&all, std::slice::from_ref(id))?
                .iter()
                .any(|dep| p.enabled && !dep.enabled)
        {
            return Err("Зависимость выключена".into());
        }
    }
    Ok(())
}
pub(super) fn apply(
    db: &Connection,
    dir: &Path,
    approved: &BTreeMap<String, String>,
    enable: &[String],
    sandbox: bool,
) -> Result<Value> {
    if approved.is_empty() || approved.len() > MAX_ITEMS {
        return Err("Пустой или слишком большой план".into());
    }
    if enable.len() > approved.len()
        || enable.iter().any(|id| !approved.contains_key(id))
        || enable.iter().collect::<BTreeSet<_>>().len() != enable.len()
    {
        return Err("Включение плагинов не подтверждено".into());
    }
    for (id, hash) in approved {
        if local::installed(db, id)? {
            return Err("Сначала удалите локальную версию плагина".into());
        }
        let p = download(db, dir, hash)?;
        if p.manifest.id != *id {
            return Err("Подмена ID".into());
        }
        let old: Option<Vec<u8>> = db
            .query_row("SELECT package FROM packages WHERE id=?", [id], |r| {
                r.get(0)
            })
            .optional()?;
        if let Some(raw) = old {
            if version(&Package::parse(&raw)?.manifest.version)? >= version(&p.manifest.version)? {
                return Err("Версия уже установлена".into());
            }
            db.execute("INSERT OR REPLACE INTO previous_packages SELECT id,package,signature FROM packages WHERE id=?",[id])?;
        }
        db.execute(
            "INSERT INTO packages VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
             package=excluded.package,signature=excluded.signature,enabled=packages.enabled OR excluded.enabled",
            params![id,p.bytes,p.signature,enable.contains(id)],
        )?;
    }
    validate_set(db, sandbox, &approved.keys().cloned().collect::<Vec<_>>())?;
    for hash in approved.values() {
        discard_download(dir, hash)?;
    }
    Ok(Value::Null)
}
fn restore(db: &Connection, id: &str, sandbox: bool) -> Result<()> {
    let prior = db
        .query_row(
            "SELECT package,signature FROM previous_packages WHERE id=?",
            [id],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()?;
    let p = if let Some((bytes, sig)) = prior
        && let Ok(previous) = item(bytes, sig, sandbox, Some(db))
        && !revoked(db, &previous.hash)?
    {
        previous
    } else if builtin_hash(id).is_some() {
        bundled(db, id)?.ok_or("Нет встроенной копии")?
    } else {
        return Err("Нет рабочей версии".into());
    };
    if p.manifest.id != id {
        return Err("Неверная резервная копия".into());
    }
    let table = package_table(db, id)?;
    if db.execute(
        &format!("UPDATE {table} SET package=?,signature=? WHERE id=?"),
        params![p.bytes, p.signature, id],
    )? != 1
    {
        return Err("Пакет не установлен".into());
    }
    db.execute("DELETE FROM previous_packages WHERE id=?", [id])?;
    Ok(())
}
pub(super) fn rollback(db: &Connection, dir: &Path, id: &str, sandbox: bool) -> Result<Value> {
    restore(db, id, sandbox)?;
    validate_set(db, sandbox, &[id.to_owned()])?;
    purge_downloads(db, dir, Some(id))?;
    Ok(Value::Null)
}
