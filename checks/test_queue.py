"""Local dashboard, project history and consent without workers or network calls."""
import json
from pathlib import Path
import sys
import tempfile
import tracemalloc
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'macOS'))
from collaboration import Team
import reviews
from team_jobs import Jobs
from team_store import by_event, local, packed, save_local, store_event, uid
import variants
sys.path.pop(0)


class Queue(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(ROOT))
        self.addCleanup(sys.path.remove, str(ROOT))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = patch.dict('os.environ', ATLAS_TESTING='1')
        env.start()
        self.addCleanup(env.stop)
        root = Path(tmp.name)
        with patch.object(Jobs, 'start'):
            self.team = Team(SimpleNamespace(root=root, database=root/'library.db'))
        self.addCleanup(self.team.close)
        self.store = self.team.store
        with self.store.db() as db:
            db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
            reviews.initialize(db)
            self.actor = self.store.actor(db, 'local')
            package = dict(name='Заказ', key='local', files={'b.html':'<p>private HTML</p>'},
                           screens=[dict(id='b', file='b.html', title='Оплата')])
            variants.write(db, 'items', 'local', dict(kind='board', title='Заказ', package=package))

    def call(self, action, **args):
        return self.team.command(dict(action=action, **args))

    def test_project_headers_refresh_only_changed_documents(self):
        with self.store.db() as db:
            reads = []
            db.set_trace_callback(lambda sql: reads.append(sql) if 'json_extract' in sql else None)
            self.assertEqual(self.team.projects(db)[0]['title'], 'Заказ')
            self.assertEqual(len(reads), 1)
            variants.write(db, 'library-meta', 'local', {'title':'Другое имя'})
            self.assertEqual(self.team.projects(db)[0]['title'], 'Другое имя')
            self.assertEqual(len(reads), 1)
            variants.write(db, 'items', 'local', {'kind':'artifact', 'title':'Файл'})
            self.assertEqual(self.team.projects(db), [])
            self.assertEqual(len(reads), 2)

    def test_ballots_reuse_only_versions_until_shared_css_changes(self):
        with self.store.db() as db:
            row = variants.record(db, 'items', 'local')
            pkg = row['package']
            pkg['screens'].append(dict(id='a', file='a.html'))
            pkg['files'].update({'a.html':'A', 'style.css':'p{color:red}'})
            pkg['css'] = ['style.css']
            variants.write(db, 'items', 'local', row)
        with patch.object(variants, 'run', wraps=variants.run) as load:
            first = self.call('ballots', board='local', ids=['a'])[0]
            with self.store.db() as db:
                save_local(db, 'accepted:local:a', first['version'])
            current = self.call('ballots', board='local', ids=['b', 'a'])
            self.assertEqual([r['id'] for r in current], ['b', 'a'])
            self.assertTrue(current[1]['accepted'])
            self.assertEqual(load.call_count, 1)
            with self.store.db() as db:
                pkg['files']['style.css'] = 'p{color:blue}'
                variants.write(db, 'items', 'local', row)
            changed = self.call('ballots', board='local', ids=['a'])[0]
            self.assertNotEqual(first['version'], changed['version'])
            self.assertFalse(changed['accepted'])
            self.assertEqual(load.call_count, 2)

    def test_detached_reply_stays_detached_in_automatic_and_explicit_questions(self):
        model = uid()
        with self.store.db() as db:
            save_local(db, 'models', {model:dict(id=model, name='Аналитик', model='local',
                                                kind='openai', url='http://127.0.0.1')})
        root = self.call('message', board='local', text='Проверь экран', anchor={'id':'b'})['id']
        topic = dict(board='local', thread=root)
        inherited = self.call('message', **topic, text='С экраном')['id']
        self.call('auto', **topic, models=[model], enabled=True)
        reply = self.call('message', **topic, text='Без экрана', anchor=None, detached=True)['id']
        with self.store.db() as db:
            self.assertEqual(by_event(db, 'local', inherited)['anchor']['id'], 'b')
            self.assertFalse(by_event(db, 'local', reply)['anchor'])
            db.execute('UPDATE team_auto SET due=0')
            self.team.jobs.auto(db)
            request, = db.execute('SELECT request FROM team_jobs').fetchone()
            automatic = by_event(db, 'local', request)
            self.assertEqual(automatic['text'], 'Без экрана')
            self.assertFalse(automatic['context']['screens'])
        ask = dict(**topic, models=[model], anchor={'id':'b'}, text='Проверь', detached=True)
        preview = self.call('preview', **ask)
        self.assertNotIn('private HTML', json.dumps(preview))
        manual = self.call('ask', **ask, version=preview['version'])['id']
        with self.store.db(False) as db:
            self.assertFalse(by_event(db, 'local', manual)['context']['screens'])
        ask.pop('detached')
        self.assertEqual([s['id'] for s in self.call('preview', **ask)['context']['screens']], ['b'])

    def test_queue_detail_omits_raw_history_and_reuses_one_snapshot(self):
        model = uid()
        with self.store.db() as db:
            save_local(db, 'models', {model:dict(id=model, name='Аналитик', model='local',
                                                kind='openai', url='http://127.0.0.1')})
        self.call('message', board='local', text='Earlier conversation')
        request = self.call('ask', board='local', models=[model], anchor={'id':'b'}, text='Обзор')['id']
        args = dict(board='local', id=request)
        hidden = self.call('task_detail', **args, previews=False)
        self.assertNotIn(b'private HTML', packed(hidden))
        self.assertNotIn(b'Earlier conversation', packed(hidden))
        self.assertEqual(hidden['screens'][0]['title'], 'Оплата')
        loaded = self.call('task_detail', **args, previews=True)
        self.assertEqual(packed(loaded).count(b'private HTML'), 1)
        self.assertNotIn(b'Earlier conversation', packed(loaded))
        job = self.call('dashboard')['jobs'][0]
        self.assertIn(b'Earlier conversation', packed(self.call('result', board='local', id=job['id'])))
        with self.store.db() as db:
            db.execute("DELETE FROM team_snapshots WHERE board='local'")
        fallback = self.call('task_detail', **args, previews=True)
        self.assertIsNone(fallback['package'])
        self.assertIn('private HTML', fallback['screens'][0]['html'])
        with self.store.db() as db:
            variants.write(db, 'library-meta', 'local', {'trashed':True})
        with self.assertRaisesRegex(ValueError, 'недоступен'):
            self.call('task_detail', **args)

    def test_old_question_keeps_every_participant_and_only_local_consents(self):
        root = self.call('message', board='local', text='Что дальше?')['id']
        with self.store.db() as db:
            request = self.store.event(db, 'local', 'ask', thread=root, text='Проверь',
                                       anchor=dict(id='b', title='Оплата'))['id']
            rows = [('local', request, 'permission', self.actor, 1),
                    ('local', request, 'completed', 'peer', 2),
                    ('local', request, 'cancelling', 'peer', 3),
                    ('other', request, 'completed', 'peer', 4),
                    ('other', uid(), 'permission', 'peer', 5)]
            rows += [('local', uid(), 'completed', self.actor, n) for n in range(6, 406)]
            db.executemany("""INSERT INTO team_jobs(board,request,state,executor,updated,id,model,
                label,task,phase,screen,title,step,grant,output)
                VALUES(?,?,?,?,?,?,?,'Модель','reply',?,'b','Вопрос','Этап','private','private')""",
                [(*row,uid(),uid(),'check' if row[2]=='cancelling' else 'initial') for row in rows])
        box = self.call('dashboard')
        self.assertEqual([(i['action'],i['request']) for i in box['inbox']], [('job',request)])
        self.assertFalse(any(i['unread'] for i in box['inbox']))
        self.assertNotIn('private', json.dumps(box))
        for result, limit in [(box,100), (self.call('state',board='local'),200)]:
            jobs = result['jobs']
            old = [j for j in jobs if j['request']==request]
            self.assertEqual([j['state'] for j in old], ['cancelling','completed','permission'])
            self.assertTrue(all(j['thread']==root and j['screen_title']=='Оплата' for j in old))
            self.assertEqual(sum(j['finished'] and j['request']!=request for j in jobs), limit)

    def test_same_title_and_revoked_copy_keep_their_distinct_access_labels(self):
        expected = {'local':(None,'',None)}
        with self.store.db() as db:
            for role, state in [('owner','active'),('editor','active'),('viewer','revoked')]:
                board = 'shared-'+uid()
                variants.write(db, 'items', board, dict(kind='board', title='Заказ'))
                db.execute("""INSERT INTO team_rooms(board,project,server,owner,role,peer_name,state)
                           VALUES(?,?,'local','other',?,'Лена',?)""",(board,uid(),role,state))
                expected[board] = (role,'Лена',state)
        for result in (self.call('dashboard'), self.call('settings',board='local')):
            self.assertEqual({p['board']:(p['role'],p['peer_name'],p['state']) for p in result['projects']
                              if p['title']=='Заказ'}, expected)

    def test_more_open_questions_than_one_decision_batch(self):
        requests = [uid() for _ in range(301)]
        anchor = self.call('anchor', board='local', anchor={'id':'b'})
        with self.store.db() as db:
            save_local(db, 'accepted:local:b', anchor['version'])
            for rid in requests:
                self.store.event(db, 'local', 'ask', event_id=rid, text='Сравни', anchor=anchor,
                                 context=dict(screens=[dict(id='b',version=anchor['version'])]))
            db.executemany("""INSERT INTO team_jobs(board,id,request,executor,label,state,screen,step,updated)
                           VALUES('local',?,?,?,'Модель','queued','b','Запуск',1)""",
                           [(uid(),rid,self.actor) for rid in requests])
        for result in (self.call('dashboard'), self.call('state',board='local')):
            self.assertCountEqual([j['request'] for j in result['jobs']], requests)
        batch = [dict(board='local', request=rid) for rid in requests]
        with self.assertRaises(ValueError):
            self.call('task_decisions', requests=batch)
        rows = self.call('task_decisions', requests=batch[:300])+self.call('task_decisions', requests=batch[300:])
        self.assertCountEqual([r['request'] for r in rows if r['status']=='accepted'], requests)

    def test_read_only_one_thread_and_ignore_a_stale_window(self):
        with self.store.db() as db:
            def post(kind='message', thread='', actor='peer'):
                event = dict(id=uid(), kind=kind, actor=actor, name='Лена', at=1, thread=thread,
                             text='Готово', anchor=dict(id='b',title='Оплата'))
                store_event(db, 'local', event)
                return event['id']
            first = post()
            second = post()
            reply = post(thread=first)
            note = post('clarification', first)
            post('vote')
            post('answer', first)
            post(actor=self.actor)
        box = self.call('dashboard')
        events = {e['id']:e for e in box['activity']}
        self.assertEqual({e['id'] for e in events.values() if e['unread']}, {first,second,reply,note})
        row = next(e for e in box['inbox'] if e['id']==reply)
        self.assertEqual((row['thread'],row['screen'],row['screen_title']), (first,'b','Оплата'))

        def unread():
            return {i['id'] for i in self.call('dashboard')['inbox'] if i['unread']}

        latest = box['activity'][0]['seq']
        self.call('read', board='local', thread=first, seq=latest)
        self.call('read', board='local', thread=first, seq=events[first]['seq'])
        self.assertEqual(unread(), {second})
        with self.store.db() as db:
            later = post(thread=first)
        self.assertEqual(unread(), {second,later})
        self.call('read', board='local', seq=latest)
        self.call('read', board='local', seq=events[first]['seq'])
        self.assertEqual(unread(), {later})
        with self.store.db(False) as db:
            self.assertIsNone(local(db,'thread-reads:local'))

    def test_thread_markers_expire_with_the_activity_window(self):
        first = self.call('message', board='local', text='Начало')['id']
        self.call('read', board='local', thread=first, seq=1)
        with self.store.db() as db:
            for n in range(500):
                last = self.store.event(db, 'local', 'message', text=str(n), thread='', anchor={})['id']
        self.call('read', board='local', thread=last, seq=501)
        with self.store.db(False) as db:
            self.assertEqual(local(db,'thread-reads:local'), {last:501})
        self.assertEqual(len(self.call('dashboard')['activity']), 500)

    def test_paged_pin_discussion_has_no_request_documents_or_foreign_messages(self):
        anchor = self.call('anchor', board='local', anchor=dict(id='b'))
        root = self.call('message', board='local', text='Оплата', anchor=dict(anchor, point=dict(x=.2, y=.3)))['id']
        args = dict(board='local', id=root)
        with self.store.db() as db:
            for n in range(45):
                self.store.event(db, 'local', 'message', thread=root, text=str(n), anchor={})
                self.store.event(db, 'local', 'message', thread='', text='Не относится к метке', anchor={})
            self.store.event(db, 'local', 'ask', thread=root, text='Сравнить', context=dict(html='x' * 500000))
        page = self.call('thread', **args)
        self.assertTrue(page['more'])
        self.assertEqual(len(page['replies']), 40)
        self.assertNotIn('context', page['replies'][-1])
        previous = self.call('thread', before=page['replies'][0]['seq'], **args)
        self.assertFalse(previous['more'])
        self.assertEqual([r['text'] for r in previous['replies'] + page['replies'][:-1]], [str(n) for n in range(45)])
        self.assertEqual(page['root']['id'], root)
        self.call('thread', resolution='closed', **args)
        self.assertTrue(self.call('state',board='local')['pins'][0]['closed'])
        self.call('message', board='local', thread=root, text='Ещё вопрос')
        self.assertFalse(self.call('thread', **args)['closed'])
        with self.assertRaises(ValueError):
            self.call('thread', board='local',id=page['replies'][0]['id'])
        with self.assertRaises(ValueError):
            self.call('thread', before=-1, **args)

    def test_long_history_does_not_load_html_into_python(self):
        with self.store.db() as db:
            context = dict(screens=[dict(html='private HTML'+'x'*65536)])
            for n in range(260):
                self.store.event(db, 'local', 'ask', text=str(n), context=context, anchor={})
        tracemalloc.start()
        try:
            page = self.call('state', board='local')
            box = self.call('dashboard')
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        self.assertLess(peak, 4<<20)
        self.assertNotIn(b'private HTML', packed([box,page]))
        self.assertTrue(page['more'])
        previous = self.call('state', board='local', before=page['feed'][0]['seq'])
        self.assertFalse(previous['more'])
        self.assertEqual([int(e['text']) for e in previous['feed']+page['feed']], list(range(260)))
