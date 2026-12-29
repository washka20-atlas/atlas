"""Bounds and failure cases for the encrypted first copy."""
from pathlib import Path
import secrets
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'macOS'))
import blob_transfer
import transport
sys.path.pop(0)


class SnapshotTests(unittest.TestCase):
    def test_explicit_mode_bound_to_words_and_iroh(self):
        pin='1'*64
        owner,peer='2'*64,'3'*64
        url='iroh://'+'4'*64+':5678'
        project,code='5'*32,'6'*32
        args=(project,code,owner,'editor',pin)
        standard=transport.invite_link(url,*args)
        fast=transport.invite_link(url,*args,blobs=True)
        self.assertNotIn('blobs',transport.parse_invite(standard))
        self.assertTrue(transport.parse_invite(fast)['blobs'])
        self.assertNotEqual(transport.words(project,code,owner,peer),
                            transport.words(project,code,owner,peer,True))
        for bad in (1, 'true', [], None):
            with self.assertRaises(ValueError):transport.invite_link(url,*args,blobs=bad)
        with self.assertRaises(ValueError):
            transport.invite_link('https://192.168.10.1',*args,blobs=True)

    def test_corruption_and_expansion_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'snapshot'
            key=secrets.token_hex(32)
            event={'kind':'snapshot','value':'hello'*133333}
            raw=transport._encode(event)
            with path.open('wb') as file:digest=blob_transfer.write_snapshot(file,raw,key)
            ticket=dict(digest=digest,original=len(raw),key=key,size=path.stat().st_size)
            self.assertEqual(blob_transfer.read_snapshot(path,ticket),event)
            for patch in [dict(original=1),dict(original=len(raw)-1),dict(original=len(raw)+1),
                          dict(key=secrets.token_hex(32)),dict(size=ticket['size']+1)]:
                with self.assertRaises(ValueError):blob_transfer.read_snapshot(path,dict(ticket,**patch))
            with path.open('r+b') as file:file.write(b'xxxx')
            with self.assertRaises(ValueError):blob_transfer.read_snapshot(path,ticket)

    def test_offer_rejects_extra_paths_and_test_ports(self):
        ticket=dict(kind='blob-snapshot',id='1'*64,hash='2'*64,digest='3'*64,client='4'*64,
                    key='5'*64,size=123,original=777)
        blob_transfer.check_offer(ticket,False)
        blob_transfer.check_offer(dict(ticket,codec=transport.ZSTD),False)
        with self.assertRaises(ValueError):blob_transfer.check_offer(dict(ticket,codec='unsupported'),False)
        for patch in [dict(port=1),dict(path='target'),dict(hash='..'),dict(size=True),dict(size=0),
                      dict(original=transport.MAX_SNAPSHOT+1),dict(size=blob_transfer.MAX_FILE+1)]:
            with self.assertRaises(ValueError):blob_transfer.check_offer(dict(ticket,**patch),False)
        with self.assertRaises(ValueError):blob_transfer.check_offer(ticket,True)
        blob_transfer.check_offer(dict(ticket,port=11111),True)

    def test_long_distance_repetition_and_declared_length(self):
        import base64
        import random
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)/'snapshot'
            key=secrets.token_hex(32)
            resource=base64.b64encode(random.Random(49).randbytes(1<<20)).decode()
            body=dict(kind='snapshot',resource=[resource]*6)
            raw=transport._encode(body)
            with path.open('wb') as file:blob_transfer.write_snapshot(file,raw,key)
            old=path.stat().st_size
            with path.open('wb') as file:digest=blob_transfer.write_snapshot(file,raw,key,True)
            ticket=dict(digest=digest,original=len(raw),key=key,size=path.stat().st_size,codec=transport.ZSTD)
            self.assertLess(ticket['size'],old//3)
            self.assertEqual(blob_transfer.read_snapshot(path,ticket),body)
            for size in (1,len(raw)-1,len(raw)+1,transport.MAX_SNAPSHOT+1):
                with self.assertRaises(ValueError):
                    blob_transfer.read_snapshot(path,dict(ticket,original=size))
            del ticket['codec']
            with self.assertRaises(ValueError):blob_transfer.read_snapshot(path,ticket)
