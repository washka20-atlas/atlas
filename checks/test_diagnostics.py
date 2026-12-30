"""Exercise local diagnostics and relay decisions without production services or credentials."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import patch

from checks.test_exchange import Client, ROOT, eventually
from macOS import atlas_debug

sys.path.insert(0,str(ROOT/'macOS'))
import gateways
sys.path.pop(0)


class DiagnosticTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.debug=atlas_debug.DebugLog(self.root)

    def test_issue_without_logging_does_not_create_a_database(self):
        data=self.debug.command({'action':'debug_report'})
        self.assertFalse(self.debug.path.exists())
        self.assertFalse(data['enabled'])
        self.assertEqual(data['issue'],data['report'].removesuffix(' | UTC'))
        self.assertIsNone(data['problem'])

    def test_issue_has_only_the_latest_problem_and_system_metadata(self):
        self.debug.set(True)
        self.debug.record('sync','pull',code='timeout',seq=19)
        self.debug.record('canvas','render',code='TypeError',trace=['workspace.js:32:2'],seq=24)
        self.debug.record('app','debug','info')
        data=self.debug.command({'action':'debug_report'})
        self.assertEqual(data['problem'],dict(area='canvas',action='render',code='TypeError'))
        self.assertEqual(data['issue'].splitlines()[1:],['canvas.render · TypeError'])
        for item in ['timeout','workspace.js','seq=24']:
            self.assertIn(item,data['report'])
            self.assertNotIn(item,data['issue'])

    def test_issue_keeps_hyphenated_operation(self):
        self.debug.set(True)
        self.debug.record('api','library-meta',code='timeout')
        summary=self.debug.command({'action':'debug_report'})['issue']
        self.assertEqual(summary.splitlines()[1:],['api.library-meta · timeout'])

    def test_limit_redaction_and_opt_out(self):
        self.debug.record('app','error')
        self.assertFalse(self.debug.path.exists())
        self.debug.set(True)
        with patch.object(atlas_debug,'LIMIT',8):
            for i in range(13):
                self.debug.record('sync','pull','retry',exc=TimeoutError('TOP-SECRET'),seq=i,
                                  trace=['x=TOP-SECRET'],host='TOP-SECRET',relay='TOP-SECRET')
        self.debug.set(False)
        self.debug.record('ui','render',code='TypeError')
        report=self.debug.command({'action':'debug_report'})
        self.assertFalse(report['enabled'])
        self.assertEqual([x['seq'] for x in report['events']],list(range(5,13)))
        self.assertNotIn('TOP-SECRET',json.dumps(report))
        self.assertNotIn(b'TOP-SECRET',self.debug.path.read_bytes())
        self.assertTrue(all(x['code']=='timeout' for x in report['events']))
        self.assertLess(len(report['issue']),1500)
        self.assertEqual(self.debug.snapshot(True)['events'],[])
        self.assertEqual(self.debug.path.stat().st_mode&0o077,0)

    def test_failures_from_service_mcp_and_browser_share_a_redacted_log(self):
        client=Client(self.root/'isolated')
        self.addCleanup(client.close)
        client.call('debug_set',enabled=True)
        for action,args in [('model_check',{'config':{'kind':'TOP-SECRET'}}),
                            ('message',{'board':'shared-invalid','text':'TOP-SECRET'}),
                            ('relay_select',{'choice':'TOP-SECRET'})]:
            with self.assertRaises(urllib.error.HTTPError):client.call(action,**args)
        client.call('debug_event',area='updates',operation='check',code='offline',
                    trace=['updates.js:150:2','/Users/TOP-SECRET/file','atlas://invite#TOP-SECRET'])
        client.call('debug_event',area='TOP-SECRET',operation='TOP-SECRET',code='TOP-SECRET',
                    trace=['index.html?item=TOP-SECRET:42','TOP-SECRET.js:43:2'])
        cmd={'jsonrpc':'2.0','id':1,'method':'tools/call',
             'params':{'name':'read_screen','arguments':{'id':'TOP-SECRET'}}}
        output=subprocess.check_output([sys.executable,'-B',ROOT/'mcp.py',self.root/'empty'],
            input=json.dumps(cmd)+'\n',text=True,env={**os.environ,'ATLAS_STATE_DIR':str(client.path)})
        self.assertTrue(json.loads(output)['result']['isError'])
        result=client.call('debug_report')
        self.assertNotIn('TOP-SECRET',json.dumps(result))
        self.assertNotIn(str(self.root),result['report'])
        by_area={row['area']:row for row in result['events']}
        self.assertTrue({'app','assistant','network','mcp','updates','api'}.issubset(by_area))
        self.assertTrue(by_area['assistant']['trace'])
        self.assertEqual(by_area['updates']['trace'],['updates.js:150:2'])
        self.assertEqual(by_area['mcp']['action'],'read_screen')
        client.close();client.open()
        self.assertTrue(client.call('debug_status')['enabled'])
        self.assertIn('mcp.read_screen',client.call('debug_report')['report'])
        client.call('debug_clear')
        self.assertFalse(client.call('debug_status')['events'])


class RelayDecisions(unittest.TestCase):
    def test_loss_latency_switch_threshold_and_blocked_echo(self):
        eu=dict(id='eu',ping=60,loss=0,https=170)
        us=dict(id='use',ping=125,loss=0,https=365)
        self.assertEqual(gateways.winner([eu,us],'use'),'eu')
        self.assertEqual(gateways.winner([{**eu,'loss':20},us]),'use')
        self.assertEqual(gateways.winner([eu,{**us,'ping':65}],'use'),'use')
        self.assertEqual(gateways.winner([{**eu,'https':None},us]),'use')
        self.assertEqual(gateways.winner([{**eu,'ping':None,'loss':None}]),'eu')
        self.assertEqual(gateways.winner([gateways.blank('eu')]),'')
        self.assertEqual(gateways.winner([eu,{**us,'udp':177}],'eu'),'use')
        self.assertEqual(gateways.winner([{**eu,'udp':369},{**us,'udp':154}]),'use')
        self.assertEqual(gateways.winner([eu,{**us,'https':None,'udp':42}]),'eu')

    def test_partial_loss_is_rechecked_and_both_rounds_count(self):
        sample='64 bytes: time=61.1 ms\n10 packets transmitted, 9 packets received, 10.0% packet loss\n'
        second='64 bytes: time=63 ms\n10 packets transmitted, 10 packets received, 0.0% packet loss\n'
        with patch.object(gateways.http.client,'HTTPSConnection') as conn, \
             patch.object(gateways.Path,'is_file',return_value=True), \
             patch.object(gateways,'echo',side_effect=[sample,second]) as run:
            conn.return_value.getresponse.return_value.status=200
            row=gateways.probe('eu',threading.Event())
            self.assertEqual(run.call_count,2)
            self.assertEqual((row['ping'],row['sent'],row['received'],row['loss']),(62,20,19,5))
        self.assertEqual(gateways.parse_echo('10 packets transmitted, 0 packets received, 100% packet loss'),
                         {'sent':10,'received':0})

    @unittest.skipUnless(os.environ.get('ATLAS_INTERNET_BINARY'),'Requires isolated helper')
    def test_consent_choices_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            client=Client(Path(tmp)/'client')
            try:
                self.assertFalse(client.call('relay_status')['checking'])
                with self.assertRaises(urllib.error.HTTPError):client.call('relay_scan')
                client.call('internet_start',consent=True,host=False)
                data=eventually(lambda:client.call('relay_status'),lambda r:not r['checking'])
                self.assertEqual(data['target'],'use')
                self.assertEqual(data['nat']['mapping'],'stable')
                self.assertFalse(data['portmap'])
                with self.assertRaises(urllib.error.HTTPError):client.call('relay_portmap',enabled=True)
                pending=client.call('relay_portmap',enabled=True,consent=True)
                self.assertTrue(pending['portmap'] and pending['portmap_pending'])
                for bad in ['https://other.invalid','other',None,42,[]]:
                    with self.assertRaises(urllib.error.HTTPError):client.call('relay_select',choice=bad)
                self.assertEqual(client.call('relay_select',choice='usw')['target'],'usw')
                client.close();client.open()
                self.assertEqual(client.call('relay_status')['choice'],'usw')
                self.assertTrue(client.call('settings')['internet']['portmap'])
                client.call('internet_stop')
                self.assertFalse(client.call('relay_status')['enabled'])
                self.assertFalse(client.call('relay_portmap',enabled=False)['portmap'])
                with self.assertRaises(urllib.error.HTTPError):client.call('relay_portmap',enabled=True,consent=True)
                client.close();client.open()
                self.assertFalse(client.call('relay_status')['portmap'])
            finally:
                client.close()
