use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
mod artifacts;
mod components;
mod legacy;
mod plugins;
use std::{
    env,
    error::Error,
    io::{self, Write},
};

// Trusted local client only. Shared rooms require membership checks in the team service.
fn visible(db: &Connection) -> rusqlite::Result<&'static str> {
    let rooms = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_rooms')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(if rooms {
        " AND NOT EXISTS(SELECT 1 FROM team_rooms WHERE board=i.k)"
    } else {
        ""
    })
}

const PERSONAL: &str = "
    FROM records AS i
    LEFT JOIN records AS m ON m.space='library-meta' AND m.k=i.k
    WHERE i.space='items' AND substr(i.k,1,7) <> 'shared-'
      AND substr(i.k,1,5) <> 'disk:' AND i.k <> 'board:atlas-desktop-workspace'
      AND NOT coalesce(json_extract(CAST(m.body AS TEXT),'$.trashed'),0)
      AND NOT coalesce(json_extract(CAST(m.body AS TEXT),'$.purged'),0)";

fn list(db: &Connection, out: &mut impl Write) -> Result<(), Box<dyn Error>> {
    let access = visible(db)?;
    let sql = format!(
        "SELECT json_object(
        'id',i.k,'revision',i.rev,
        'title',coalesce(nullif(json_extract(CAST(m.body AS TEXT),'$.title'),''),
                         json_extract(CAST(i.body AS TEXT),'$.title')),
        'kind',json_extract(CAST(i.body AS TEXT),'$.kind'),
        'screens',json((SELECT json_group_array(json_object(
            'index',s.key,'id',json_extract(s.value,'$.id'),
            'title',CASE WHEN json_type(s.value,'$.title')='text' THEN json_extract(s.value,'$.title')
                         ELSE json_extract(s.value,'$.file') END))
          FROM json_each(CAST(i.body AS TEXT),'$.package.screens') AS s
          WHERE json_type(s.value,'$.file')='text')))
        {PERSONAL} {access} ORDER BY i.k"
    );
    let mut statement = db.prepare(&sql)?;
    for row in statement.query_map([], |row| row.get::<_, String>(0))? {
        writeln!(out, "{}", row?)?;
    }
    Ok(())
}

fn screen(db: &Connection, board: &str, rev: i64, id: &str) -> rusqlite::Result<Option<String>> {
    resource(db, board, rev, Some(id), None)
}

fn resource(
    db: &Connection,
    board: &str,
    rev: i64,
    id: Option<&str>,
    index: Option<u32>,
) -> rusqlite::Result<Option<String>> {
    let access = visible(db)?;
    // Resolve only files referenced by active screens, never a caller-provided file path.
    let sql = format!(
        "SELECT (
        SELECT CASE WHEN count(*)=1 THEN max(f.value) END
        FROM json_each(CAST(i.body AS TEXT),'$.package.screens') AS s
        JOIN json_each(CAST(i.body AS TEXT),'$.package.files') AS f
          ON f.key=json_extract(s.value,'$.file')
        WHERE f.type='text' AND (
          (json_extract(s.value,'$.id')=?3 AND ?3<>'') OR
          (s.key=?4 AND coalesce(json_extract(s.value,'$.id'),'')=''))
    ) {PERSONAL} {access} AND i.k=?1 AND i.rev=?2"
    );
    db.query_row(&sql, params![board, rev, id, index], |row| {
        row.get::<_, Option<String>>(0)
    })
    .optional()
    .map(Option::flatten)
}

fn main() -> Result<(), Box<dyn Error>> {
    let usage = "atlas-core <library.sqlite3> list | screen <board> <revision> <id> | legacy-screen <board> <revision> <index>";
    let mut args = env::args_os().skip(1);
    let path = args.next().ok_or(usage)?;
    let command = args
        .map(|arg| arg.into_string().map_err(|_| usage))
        .collect::<Result<Vec<_>, _>>()?;
    if legacy::dispatch(&path, &command)? {
        return Ok(());
    }
    if let [op, args @ ..] = command.as_slice()
        && op == "components"
    {
        return components::dispatch(std::path::Path::new(&path), args);
    }
    if command == ["artifacts"] {
        return artifacts::dispatch(std::path::Path::new(&path));
    }
    if command == ["plugins"] {
        return plugins::dispatch(std::path::Path::new(&path))
            .map_err(|err| err.to_string().chars().take(512).collect::<String>().into());
    }
    let mut connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let db = connection.transaction()?;
    let mut out = io::stdout().lock();
    match command.as_slice() {
        [op] if op == "list" => list(&db, &mut out)?,
        [op, board, revision, id] if op == "screen" || op == "legacy-screen" => {
            let revision = revision.parse()?;
            let html = if op == "screen" {
                screen(&db, board, revision, id)?
            } else {
                resource(&db, board, revision, None, Some(id.parse()?))?
            }
            .ok_or("Экран или версия недоступны")?;
            out.write_all(html.as_bytes())?;
        }
        _ => return Err(usage.into()),
    }
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_active_personal_screens_at_requested_revision() -> Result<(), Box<dyn Error>> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k));",
        )?;
        let body = br#"{"title":"Initial","kind":"board","package":{"screens":[{"id":"a","file":"a.html","title":42}],"files":{"a.html":"<p>A</p>","removed.html":"private"}}}"#;
        for (space, key) in [
            ("items", "local"),
            ("items", "shared-old"),
            ("team-items", "team"),
            ("items", "trash"),
            ("items", "gone"),
        ] {
            db.execute(
                "INSERT INTO records VALUES (?,?,7,?)",
                params![space, key, body.as_slice()],
            )?;
        }
        db.execute_batch(
            r#"INSERT INTO records VALUES
            ('library-meta','local',1,'{"title":"Updated"}'),
            ('library-meta','trash',1,'{"trashed":true}'),
            ('library-meta','gone',1,'{"purged":true}')"#,
        )?;
        let mut output = Vec::new();
        list(&db, &mut output)?;
        assert_eq!(
            String::from_utf8(output)?.trim(),
            r#"{"id":"local","revision":7,"title":"Updated","kind":"board","screens":[{"index":0,"id":"a","title":"a.html"}]}"#
        );
        assert_eq!(screen(&db, "local", 7, "a")?.as_deref(), Some("<p>A</p>"));
        for id in ["shared-old", "team", "trash", "gone", "unknown"] {
            assert_eq!(screen(&db, id, 7, "a")?, None);
        }
        assert_eq!(screen(&db, "local", 6, "a")?, None);
        assert_eq!(screen(&db, "local", 7, "removed.html")?, None);
        assert_eq!(resource(&db, "local", 7, None, Some(0))?, None);
        db.execute("UPDATE records SET body=json_remove(CAST(body AS TEXT),'$.package.screens[0].id'),rev=8 WHERE k='local' AND space='items'", [])?;
        assert_eq!(
            resource(&db, "local", 8, None, Some(0))?.as_deref(),
            Some("<p>A</p>")
        );
        assert_eq!(resource(&db, "local", 7, None, Some(0))?, None);
        assert_eq!(resource(&db, "local", 8, None, Some(1))?, None);
        db.execute_batch(
            "CREATE TABLE team_rooms(board TEXT); INSERT INTO team_rooms VALUES('local');",
        )?;
        assert_eq!(resource(&db, "local", 8, None, Some(0))?, None);
        let mut hidden = Vec::new();
        list(&db, &mut hidden)?;
        assert!(hidden.is_empty());
        Ok(())
    }
}
