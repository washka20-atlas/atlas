"""Exchange network summaries over real iroh loopback, including read-only invitations."""
import json
import math
import os
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

from checks.test_exchange import Client, eventually


NAT = dict(udp4=True, udp6=False, mapping='stable', public4=True, public6=False)


@unittest.skipUnless(os.environ.get('ATLAS_INTERNET_BINARY'), 'Requires loopback iroh')
class PeerNetwork(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.owner = Client(home / 'owner')
        self.addCleanup(self.owner.close)
        self.owner.call('debug_set', enabled=True)
        self.source = self.owner.board()
        self.url = self.owner.call('internet_start', host=True, consent=True)['url']
        port = self.owner.call('settings')['internet']['test_port']
        env = patch.dict(os.environ, ATLAS_INTERNET_TEST_PORT=str(port))
        env.start()
        self.addCleanup(env.stop)
        self.guest = Client(home / 'guest')
        self.addCleanup(self.guest.close)
        self.guest.call('debug_set', enabled=True)

    def state(self, client):
        return client.call('state', board=self.board)

    def invite(self, role):
        offer = self.owner.call('share', board=self.source, server=self.url, role=role)
        self.board = offer['board']
        joined = self.guest.call('join', link=offer['link'], consent=True)
        self.assertEqual(self.board, joined['board'])
        pending = eventually(lambda: self.state(self.owner)['room']['pending'], bool)
        self.owner.call('accept', board=self.board, device=pending, words=joined['words'])

    def assert_network(self, client, role):
        # Keep invitation, device and server identifiers out of eventual-failure logs.
        def ready():
            room = self.state(client)['room']
            network = room.get('network') or {}
            path = network.get('path') or {}
            return (room['state'], room['connection'], bool(network.get('local')),
                    bool(network.get('peer')), path.get('route'), path.get('rtt_ms') is not None)

        eventually(ready, lambda row: row == ('active', 'online', True, True, 'direct', True), timeout=30)
        room = self.state(client)['room']
        self.assertEqual(room['role'], role)
        self.assertIsNone(room.get('presence'))
        network = room['network']
        self.assertEqual(set(network), {'local', 'peer', 'path'})
        for side in ('local', 'peer'):
            self.assertEqual(set(network[side]), set(NAT))
            for key, expected in NAT.items():
                self.assertIs(type(network[side][key]), type(expected))
                self.assertEqual(network[side][key], expected)
        path = network['path']
        self.assertEqual(set(path), {'route', 'rtt_ms', 'rx_bps', 'tx_bps'})
        self.assertEqual(path['route'], 'direct')
        for metric in ('rtt_ms', 'rx_bps', 'tx_bps'):
            value = path[metric]
            self.assertIn(type(value), (int, float))
            self.assertTrue(math.isfinite(value) and value >= 0, metric)
        self.assertIsNone(client.call('watch', board=self.board, rev=0)['presence'])

    def assert_private_diagnostics(self, client):
        status = client.call('relay_status')
        self.assertEqual(status['nat'], NAT)
        udp = {row['id']: row['udp'] for row in status['relays']}
        self.assertEqual((udp['use'], udp['usw']), (168, 245))
        debug = client.call('debug_report')
        self.assertTrue(debug['events'])
        text = json.dumps([status, debug, self.state(client)['room']['network']])
        private = r'iroh://|atlas://|localhost|(?:\d{1,3}\.){3}\d{1,3}|::1\b|[0-9a-f]{64}'
        self.assertFalse(re.search(private, text, re.I), 'Diagnostics exposed an address or key')

    def restart(self):
        self.guest.call('internet_stop')
        self.guest.close()
        self.owner.close()
        self.owner.open()
        eventually(lambda: self.owner.call('settings')['internet']['running'], bool)
        info = self.owner.call('settings')['internet']
        self.assertTrue(info['url'] == self.url)
        os.environ['ATLAS_INTERNET_TEST_PORT'] = str(info['test_port'])
        self.guest.open()
        self.assertFalse(self.guest.call('settings')['internet']['enabled'])
        # Neither profile should restore peer readings from a previous connection.
        for client in (self.owner, self.guest):
            network = self.state(client)['room'].get('network') or {}
            self.assertFalse(network.get('peer'))
            self.assertIsNone(self.state(client)['room']['peerStatus'])
        self.guest.call('internet_start', host=False, consent=True)

    def exchange(self, role):
        self.invite(role)
        self.assert_network(self.owner, 'owner')
        self.assert_network(self.guest, role)
        clients = (self.owner, self.guest)
        copies = [client.api('items?id='+self.board) for client in clients]
        self.assertEqual(copies[0]['value']['package']['files'], copies[1]['value']['package']['files'])

        point = dict(x=17, y=41, page='Network test page')
        self.owner.call('presence', board=self.board, point=point)
        eventually(lambda: (self.state(self.guest)['room'].get('presence') or {}).get('page'),
                   lambda page: page == point['page'])
        for client in clients:
            self.assertEqual(self.state(client)['feed'], [])

        self.restart()
        self.assert_network(self.owner, 'owner')
        self.assert_network(self.guest, role)
        sender, receiver = clients if role == 'viewer' else clients[::-1]
        sender.call('message', board=self.board, text='after reconnect')
        eventually(lambda: len(self.state(receiver)['feed']), bool)
        eventually(lambda:self.state(sender)['room']['delivery']['state'],lambda state:state=='applied')
        self.assertEqual(self.state(sender)['room']['peerStatus'],{'state':'online'})
        for client, before in zip(clients, copies):
            rows = self.state(client)['feed']
            self.assertEqual([(row['kind'], row.get('text')) for row in rows], [('message', 'after reconnect')])
            self.assertEqual(client.api('items?id='+self.board), before)
            self.assert_private_diagnostics(client)

    def test_viewer_peer_network(self):
        self.exchange('viewer')

    def test_editor_peer_network(self):
        self.exchange('editor')


if __name__ == '__main__':
    unittest.main()
