"""Only a recorded joint answer counts, scoped by project and request."""
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'macOS'))
from team_jobs import Jobs
from team_store import Store, save_local
sys.path.pop(0)


class TaskList(unittest.TestCase):
    def test_group_scope_and_privacy(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store = Store(Path(temp.name) / 'tasks.db')
        api = Jobs(SimpleNamespace(store=store))
        with store.db() as db:
            for board, rid, model in [('a','first','one'), ('a','first','two'), ('b','first','two'), ('a','next','one')]:
                db.execute("""INSERT INTO team_jobs
                    (board,id,request,actor,executor,model,label,task,phase,screen,title,state,step,updated,output,grant,expires)
                    VALUES (?,?,?,'local','local',?,'Alias','reply','check','screen','Review','completed','Ready',
                            0,'private output','private approval',0)""", (board,rid+model,rid,model))
            db.execute("""INSERT INTO team_feed(board,id,actor,kind,at,body)
                        VALUES ('a','ok','local','consensus',1,?)""",
                       (json.dumps({'request':'first','text':'private answer'}).encode(),))
            tasks, pending = api.dashboard(db)
            self.assertFalse(pending)
            self.assertEqual(len(tasks), 4)
            self.assertEqual({row['model'] for row in tasks}, {'one', 'two'})
            self.assertNotIn('private', json.dumps(tasks))
            for row in tasks + api.list(db, 'a'):
                self.assertTrue(row['finished'])
                self.assertIs(row['consensus'], (row['board'], row['request']) == ('a', 'first'))

            actor = store.actor(db, 'a')
            db.execute("UPDATE team_jobs SET state='permission', executor=? WHERE request='next'", (actor,))
            db.execute("UPDATE team_jobs SET state='permission', executor='remote' WHERE board='b'")
            _, pending = api.dashboard(db)
            self.assertEqual([(row['request'],row['board']) for row in pending], [('next','a')])
            db.execute("""INSERT INTO records(k,space,body) VALUES ('a','library-meta','{"trashed":true}'),
                                                      ('b','library-meta','{"purged":true}')""")
            self.assertEqual(api.dashboard(db), ([],[]))

    def test_decisions_are_versioned_and_batched(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store = Store(Path(temp.name) / 'tasks.db')
        calls = []
        first = dict(id='a', version='v1', mine=True, peer=False, accepted=True)
        second = dict(id='b', version='v2', mine=False, peer=False, accepted=False)

        def ballots(db, board, ids):
            calls.append((board, sorted(ids)))
            return [first, second]

        api = Jobs(SimpleNamespace(store=store, ballots=ballots))
        requests = []
        with store.db() as db:
            for board, rid, version in [('alpha','pair','v1'), ('alpha','stale','old'), ('beta','pair','v1')]:
                requests.append(dict(board=board,request=rid))
                db.execute("INSERT INTO team_jobs(board,id,request,screen) VALUES (?,?,?,'a')",(board,rid,rid))
                screens = [dict(id='a',version=version),dict(id='b',version='v2'),dict(id='neighbor',version='n')]
                event = dict(anchor=dict(ids=['a','b']),context=dict(screens=screens,messages=['private']))
                db.execute("""INSERT INTO team_feed(board,id,actor,kind,at,body) VALUES (?,?,'local','ask',0,?)""",
                           (board,rid,json.dumps(event).encode()))
            save_local(db,'accepted:alpha:neighbor','n')
            self.assertTrue(all(r['status']=='open' for r in api.decisions(db,requests)))
            self.assertFalse(calls, 'No board loads for a neighbor or an unvoted board')
            save_local(db,'accepted:alpha:a','v1')
            save_local(db,'votes:alpha:accept:b',dict(people=['peer']))
            status = api.decisions(db,requests)
            self.assertEqual(calls, [('alpha',['a','b'])])
            self.assertNotIn('private', json.dumps(status))
            self.assertEqual({(r['board'],r['request']):r['status'] for r in status}, {
                ('alpha','pair'):'accepted_a', ('alpha','stale'):'open', ('beta','pair'):'open'})
            first['accepted'] = False
            self.assertEqual(api.decisions(db,requests[:1])[0]['status'],'waiting')
            second['peer'] = True
            self.assertEqual(api.decisions(db,requests[:1])[0]['status'],'split')
            first['version'] = 'edited'
            self.assertEqual(api.decisions(db,requests[:1])[0]['status'],'turn')
            second['accepted'] = True
            self.assertEqual(api.decisions(db,requests[:1])[0]['status'],'accepted_b')
            second['version'] = 'edited'
            self.assertEqual(api.decisions(db,requests[:1])[0]['status'],'open')
            with self.assertRaises(ValueError):
                api.decisions(db,requests*101)
