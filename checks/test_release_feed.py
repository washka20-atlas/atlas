"""Verify product metadata and test both feeds without a signing key or a network."""
import base64
import unittest
from xml.etree import ElementTree as ET

from macOS import release_feed as publisher


class Release(unittest.TestCase):
    def test_build_and_architecture(self):
        data, info = publisher.release()
        self.assertEqual(len(base64.b64decode(info['SUPublicEDKey'],validate=True)),32)
        for key in ('SURequireSignedFeed','SURequireFeedBundleIdentifier','SUVerifyUpdateBeforeExtraction'):
            self.assertTrue(info[key])
        self.assertFalse(info['SUEnableAutomaticChecks'])
        self.assertFalse(info['SUAllowsAutomaticUpdates'])
        self.assertFalse(info['SUEnableSystemProfiling'])
        version = data['version']
        repo = 'https://github.com/washka20-atlas/atlas'
        self.assertEqual(info['SUFeedURL'], f'{repo}/releases/latest/download/atlas-arm64.xml')
        self.assertEqual(publisher.ATLAS, 'https://github.com/washka20/atlas')
        notes = publisher.github_notes(data)
        self.assertIn(f'{repo}/blob/v{version}/docs/macos.md',notes)
        for arch in publisher.ARCHS:
            sig = base64.b64encode(bytes(64)).decode()
            feed = ET.fromstring(publisher.appcast(data, info, arch, 34000, sig, 0))
            ns = {'s':publisher.SPARKLE,'atlas':publisher.ATLAS}
            self.assertEqual(feed.findtext('channel/s:bundleIdentifier','',ns),info['CFBundleIdentifier'])
            item = feed.find('channel/item')
            self.assertEqual(item.findtext('s:version','',ns),str(data['build']))
            self.assertEqual(item.findtext('s:shortVersionString','',ns),version)
            self.assertIn(data['en'][0],item.findtext('description'))
            self.assertIn(data['ru'][0],item.findtext('atlas:notesRU','',ns))
            download = item.find('enclosure')
            self.assertEqual(download.get('url'), f'https://github.com/washka20/atlas/releases/download/v{version}/Atlas-{version}-macOS-{arch}.dmg')
            self.assertEqual(download.get('length'),'34000')
            self.assertEqual(download.get('{'+publisher.SPARKLE+'}edSignature'),sig)
            self.assertEqual(item.findtext('link'), f'{repo}/releases/tag/v{version}')
            self.assertIn(f'{repo}/releases/download/v{version}/Atlas-{version}-macOS-{arch}.dmg',notes)
        with self.assertRaises(ValueError):
            publisher.filename(version,'other')
        with self.assertRaises(ValueError):
            publisher.appcast(data,info,'arm64',34000,'',0)
