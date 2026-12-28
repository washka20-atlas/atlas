import gc
import unittest
import weakref

from macOS import projects


class VisualKeyTest(unittest.TestCase):
    def test_release_files_without_waiting_for_cycle_collection(self):
        class Files(dict):
            pass

        screen = {'file': 'index.html'}
        files = Files({'index.html': '<p>Atlas</p>', 'app.css': '@import "base.css";',
                       'base.css': '@import "app.css";'})
        pkg = {'files': files, 'css': ['app.css']}
        ref = weakref.ref(files)
        if gc.isenabled():
            gc.disable()
            self.addCleanup(gc.enable)
        before = projects.visual_key(pkg, screen)
        files['base.css'] += 'p { color: red }'
        self.assertNotEqual(before, projects.visual_key(pkg, screen))
        del pkg, files
        self.assertIsNone(ref())
