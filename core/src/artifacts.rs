//! Trusted shell commands for standalone HTML. Nothing here resolves a document path on disk.
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Files = BTreeMap<String, String>;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_REQUEST: usize = 2 * MAX_BYTES;
const EXTENSIONS: &[&str] = &[
    "html", "htm", "css", "js", "mjs", "json", "txt", "png", "jpg", "jpeg", "gif", "webp", "avif",
    "ico", "svg", "woff", "woff2", "ttf", "otf",
];
const UNAVAILABLE: &str = "Артефакт или эта версия недоступны";

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    List,
    Open {
        id: String,
        revision: i64,
    },
    Import {
        title: String,
        entry: String,
        files: Files,
        operation_id: Option<String>,
    },
    Copy {
        id: String,
        revision: i64,
        operation_id: Option<String>,
    },
}

fn validate(entry: &str, files: &Files) -> Result<()> {
    let ext = |s: &str| {
        s.rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .unwrap_or_default()
    };
    if files.len() > 256
        || files.values().map(String::len).sum::<usize>() > MAX_BYTES
        || !matches!(ext(entry).as_str(), "html" | "htm")
        || files.get(entry).is_none_or(|s| s.trim().is_empty())
    {
        return Err("Нужен HTML и до 256 файлов общим размером до 32 МиБ".into());
    }
    let mut names = BTreeSet::new();
    for path in files.keys() {
        if path.len() > 1024
            || path.contains(['\\', ':', '?', '#', '%'])
            || path.chars().any(char::is_control)
            || path
                .split('/')
                .any(|p| p.is_empty() || p.starts_with('.') || p.len() > 255 || p.trim() != p)
            || !names.insert(path.to_lowercase())
            || !EXTENSIONS.contains(&ext(path).as_str())
        {
            return Err("Недопустимый путь или тип ресурса".into());
        }
    }
    if names.iter().any(|name| {
        name.match_indices('/')
            .any(|(i, _)| names.contains(&name[..i]))
    }) {
        return Err("Совпадают имена файла и папки".into());
    }
    Ok(())
}

#[derive(Serialize)]
struct Summary {
    id: String,
    title: String,
    revision: i64,
    #[serde(skip)]
    package: Option<String>,
}

fn select(db: &Connection, target: Option<&str>) -> Result<Vec<Summary>> {
    let access = super::visible(db)?;
    let fields = if target.is_some() {
        ",coalesce(CAST(d.body AS TEXT),json_extract(CAST(a.body AS TEXT),'$.package'))"
    } else {
        ",NULL"
    };
    // library.js prefers the saved draft. Equal item and draft counters are distinct revisions.
    let sql = format!("WITH artifacts AS (
        SELECT i.k,i.rev,i.body,coalesce(nullif(json_extract(CAST(m.body AS TEXT),'$.title'),''),
               json_extract(CAST(i.body AS TEXT),'$.title'),i.k) AS title
        {} {access} AND (?1 IS NULL OR i.k=?1) AND json_extract(CAST(i.body AS TEXT),'$.kind')='artifact')
        SELECT a.k,a.title,coalesce(-d.rev,a.rev) {fields}
        FROM artifacts AS a LEFT JOIN records AS d ON d.space='drafts'
             AND d.k='atlas-library-view:/index.html:'||a.k||':draft'
        WHERE CASE WHEN d.rev IS NOT NULL THEN json_array_length(CAST(d.body AS TEXT),'$.screens')
                   ELSE json_array_length(CAST(a.body AS TEXT),'$.package.screens') END=1
        ORDER BY a.k",super::PERSONAL);
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map([target], |row| {
        Ok(Summary {
            id: row.get(0)?,
            title: row.get(1)?,
            revision: row.get(2)?,
            package: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn load(db: &Connection, id: &str, revision: i64) -> Result<(Summary, Value)> {
    let mut doc = select(db, Some(id))?
        .pop()
        .filter(|row| row.revision == revision)
        .ok_or(UNAVAILABLE)?;
    let raw = doc.package.take().ok_or(UNAVAILABLE)?;
    if raw.len() > MAX_REQUEST {
        return Err("Документ слишком велик".into());
    }
    let mut package: Value = serde_json::from_str(&raw)?;
    let entry = package["screens"][0]["file"]
        .as_str()
        .ok_or(UNAVAILABLE)?
        .to_owned();
    let files: Files = serde_json::from_value(package["files"].take())?;
    validate(&entry, &files)?;
    package["files"] = serde_json::to_value(files)?;
    Ok((doc, package))
}

fn insert(db: &Connection, kind: &str, title: &str, mut package: Value) -> Result<Value> {
    let id: String = db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
    package["key"] = json!(id);
    package["name"] = json!(title);
    package["schema"] = json!(1);
    package["demo"] = json!(false);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    let mut item = json!({"id":id,"title":title,"kind":kind,"count":1,"time":now});
    item["package"] = package;
    db.execute(
        "INSERT INTO records(space,k,rev,body) VALUES ('items',?1,1,?2)",
        params![id, serde_json::to_vec(&item)?],
    )?;
    Ok(json!({"id":id,"title":title,"revision":1}))
}

fn execute(db: &Connection, action: Action) -> Result<Value> {
    let operation = match &action {
        Action::List => return Ok(serde_json::to_value(select(db, None)?)?),
        Action::Open { id, revision } => {
            let (item, mut package) = load(db, id, *revision)?;
            let mut doc = serde_json::to_value(item)?;
            doc["entry"] = package["screens"][0]["file"].take();
            doc["files"] = package["files"].take();
            return Ok(doc);
        }
        Action::Import { operation_id, .. } | Action::Copy { operation_id, .. } => operation_id,
    };
    let mut receipt = None;
    if let Some(id) = operation {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        {
            return Err("Неверный идентификатор операции".into());
        }
        let key = format!("artifacts:{id}");
        let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&action)?));
        db.execute_batch("CREATE TABLE IF NOT EXISTS legacy_operations(id TEXT PRIMARY KEY,digest TEXT,result BLOB)")?;
        let prior = db
            .query_row(
                "SELECT digest,result FROM legacy_operations WHERE id=?1",
                [&key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
            )
            .optional()?;
        if let Some((saved, body)) = prior {
            if saved != digest {
                return Err("Идентификатор уже использован для другой операции".into());
            }
            return Ok(serde_json::from_slice(&body)?);
        }
        receipt = Some((key, digest));
    }
    let result = match action {
        Action::Import {
            title,
            entry,
            files,
            ..
        } => {
            let title = title.trim();
            if title.is_empty()
                || title.chars().count() > 160
                || title.chars().any(char::is_control)
            {
                return Err("Введите название длиной до 160 символов".into());
            }
            validate(&entry, &files)?;
            let mut package = json!({"screens":[{"id":"main","title":title,"file":entry}],"css":[],"kits":{},"themes":{}});
            package["files"] = serde_json::to_value(files)?;
            insert(db, "artifact", title, package)?
        }
        Action::Copy { id, revision, .. } => {
            let (doc, mut package) = load(db, &id, revision)?;
            package.as_object_mut().ok_or(UNAVAILABLE)?.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "screens" | "css" | "themes" | "kits" | "pages" | "files"
                )
            });
            let title = doc.title.chars().take(152).collect::<String>() + " — копия";
            insert(db, "board", &title, package)?
        }
        _ => unreachable!(),
    };
    if let Some((key, digest)) = receipt {
        db.execute(
            "INSERT INTO legacy_operations VALUES (?,?,?)",
            params![key, digest, serde_json::to_vec(&result)?],
        )?;
    }
    Ok(result)
}

fn run(path: &Path, action: Action) -> Result<Value> {
    if !path.is_absolute()
        || path.file_name() != Some("library.sqlite3".as_ref())
        || path.is_symlink()
        || path
            .metadata()
            .is_ok_and(|m| !m.is_file() || m.nlink() != 1)
    {
        return Err("Недопустимый путь к библиотеке".into());
    }
    let import = matches!(action, Action::Import { .. });
    let writing = import || matches!(action, Action::Copy { .. });
    if writing {
        crate::legacy::protect(path)?;
    }
    if matches!(action, Action::List) && !path.try_exists()? {
        return Ok(json!([]));
    }
    let flags = if writing {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    if import && !path.try_exists()? {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path.parent().ok_or("Нет папки профиля")?)?;
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
    }
    let mut db = Connection::open_with_flags(path, flags)?;
    let tx = db.transaction_with_behavior(if writing {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    if import {
        tx.execute_batch("CREATE TABLE IF NOT EXISTS records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))")?;
    }
    if matches!(action, Action::List)
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='records')",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(json!([]));
    }
    let result = execute(&tx, action)?;
    tx.commit()?;
    Ok(result)
}

pub fn dispatch(path: &Path) -> Result<()> {
    let mut data = Vec::new();
    io::stdin()
        .take((MAX_REQUEST + 1) as u64)
        .read_to_end(&mut data)?;
    if data.len() > MAX_REQUEST {
        return Err("Слишком большой запрос".into());
    }
    let action = serde_json::from_slice(&data)?;
    drop(data);
    let result = run(path, action)?;
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k));",
        )?;
        Ok(db)
    }

    #[test]
    fn old_artifact_prefers_current_draft_and_skips_shared_or_hidden_items() -> Result<()> {
        let db = database()?;
        let body=br#"{"kind":"artifact","title":"Old","package":{"screens":[{"file":"index.html"}],"files":{"index.html":"old"}}}"#;
        for id in ["old", "room", "shared-abc", "trash", "purged"] {
            db.execute(
                "INSERT INTO records VALUES('items',?,7,?)",
                params![id, body.as_slice()],
            )?;
        }
        db.execute_batch(r#"CREATE TABLE team_rooms(board TEXT); INSERT INTO team_rooms VALUES('room');
          INSERT INTO records VALUES ('library-meta','old',2,'{"title":"Renamed"}'),
              ('library-meta','trash',1,'{"trashed":true}'),('library-meta','purged',1,'{"purged":true}');"#)?;
        assert_eq!(
            execute(&db, Action::List)?,
            json!([{"id":"old","title":"Renamed","revision":7}])
        );
        for id in ["room", "shared-abc", "trash", "purged"] {
            assert!(load(&db, id, 7).is_err());
        }
        db.execute_batch(
            r#"INSERT INTO records VALUES ('drafts','atlas-library-view:/index.html:old:draft',7,
            '{"screens":[{"file":"draft.htm","width":320}],"files":{"draft.htm":"latest"}}');"#,
        )?;
        assert!(load(&db, "old", 7).is_err());
        let doc = execute(
            &db,
            Action::Open {
                id: "old".into(),
                revision: -7,
            },
        )?;
        assert_eq!(doc["files"]["draft.htm"], "latest");
        db.execute(
            "UPDATE records SET body=?1 WHERE space='drafts'",
            [r#"{"screens":[{},{}]}"#],
        )?;
        assert_eq!(execute(&db, Action::List)?, json!([]));
        Ok(())
    }

    #[test]
    fn copy_is_independent_and_replay_is_idempotent() -> Result<()> {
        let db = database()?;
        let files =
            json!({"index.html":"<img src=img/a.png>","img/a.png":"data:image/png;base64,QQ=="});
        let request = json!({"action":"import","title":"A","entry":"index.html","files":files,"operation_id":"import-1"});
        let send = |req: &Value| execute(&db, serde_json::from_value(req.clone())?);
        let source = send(&request)?;
        assert_eq!(send(&request)?, source);
        let copy = json!({"action":"copy","id":source["id"],"revision":1,"operation_id":"copy-1"});
        let board = send(&copy)?;
        assert_eq!(send(&copy)?, board);
        assert!(
            send(
                &json!({"action":"copy","id":source["id"],"revision":1,"operation_id":"import-1"})
            )
            .is_err()
        );
        assert_ne!(board["id"], source["id"]);
        db.execute(
            "DELETE FROM records WHERE k=?1",
            [source["id"].as_str().unwrap()],
        )?;
        let body: Vec<u8> = db.query_row("SELECT body FROM records", [], |row| row.get(0))?;
        let row: Value = serde_json::from_slice(&body)?;
        assert_eq!(row["kind"], "board");
        assert_eq!(row["package"]["key"], board["id"]);
        assert_eq!(row["package"]["files"], files);
        assert_eq!(execute(&db, Action::List)?, json!([]));
        Ok(())
    }

    #[test]
    fn rejects_unsafe_or_ambiguous_resource_names() {
        for name in [
            "../bad.js",
            "/a.js",
            "a//b.css",
            "a\\b.css",
            "x/%2e%2e/a.js",
            "A.HTML",
            "a.html/x.png",
            "x:evil.js",
            "x.exe",
        ] {
            let files = Files::from([("a.html".into(), "ok".into()), (name.into(), "data".into())]);
            assert!(validate("a.html", &files).is_err(), "{name}");
        }
    }
}
