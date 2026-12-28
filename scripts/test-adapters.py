"""Small behavior checks that do not need a debugger or Docker."""
import contextlib
import io
from pathlib import Path
import sys
import json
import subprocess
import shutil
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'adapters' / d) for d in ('python', 'c')]
from memviz_py_adapter import PythonTracer
with patch.dict(sys.modules, lldb=types.SimpleNamespace()):
    import trace_lldb


def trace(source, **options):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / 'main.py'
        path.write_text(source, encoding='utf-8')
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            result = PythonTracer(path, **options).run()
        return result, output.getvalue()


class AdapterTests(unittest.TestCase):
    def test_last_write(self):
        for source, value in [('x = 42','42'), ('x = 1\nx += 1','2')]:
            result, _ = trace(source)
            self.assertEqual(result['steps'][-1]['statics']['x']['value'], value)
        result, _ = trace('a = []\na.append(7)')
        self.assertEqual(result['steps'][-1]['heap'][0]['elements'][0]['value'], '7')

    def test_return_before_pop(self):
        result, _ = trace('def f():\n    x = 42\nf()')
        steps = result['steps']
        self.assertEqual(steps[-2]['frames'][0]['locals'][0]['value']['value'], '42')
        self.assertEqual(steps[-1]['method'], '<module>')
        self.assertEqual(sum(e['type']=='return' for s in steps for e in s['events']), 1)

    def test_limits(self):
        result, _ = trace('x = 42', max_steps=1)
        self.assertTrue(result['meta']['truncated'])
        result, _ = trace('pass', max_steps=1)
        self.assertFalse(result['meta']['truncated'])

    def test_object_budget(self):
        exact, _ = trace('a = [[]]\nb = a[0]\na.append(a)', max_objects=2)
        self.assertFalse(exact['meta']['truncated'])
        last = exact['steps'][-1]
        self.assertEqual(len(last['heap']), 2)
        self.assertEqual(last['heap'][0]['elements'][1]['id'], last['statics']['a']['id'])
        self.assertEqual(last['heap'][0]['elements'][0]['id'], last['statics']['b']['id'])
        over, output = trace('a = []\nb = []\na.append({})\nc = a\nprint(len(a))', max_objects=2)
        self.assertEqual(output, '1\n')
        self.assertTrue(over['meta']['truncated'])
        self.assertEqual(over['meta']['truncationReason'], 'max-objects')
        self.assertEqual(over['meta']['exitCode'], 0)
        last = over['steps'][-1]
        self.assertTrue(last['objectsOmitted'])
        self.assertEqual(last['statics']['b']['type'], 'omitted')
        self.assertEqual(last['statics']['a'], last['statics']['c'])
        self.assertFalse(any(e['type']=='gc' for s in over['steps'] for e in s['events']))
        large, output = trace('a=[[[0] for _ in range(20)] for _ in range(20)]\nprint(a[-1][-1])')
        self.assertEqual(output,'[0]\n')
        self.assertEqual(large['meta']['truncationReason'], 'max-objects')
        for step in large['steps']:
            ids = {o['id'] for o in step['heap']}
            self.assertLessEqual(len(ids), 200)
            for obj in step['heap']:
                for value in obj.get('elements', []):
                    if value['kind'] == 'ref':
                        self.assertIn(value['id'], ids)

    def test_transparency(self):
        source = """import weakref
class Item:
    count = 0
    def __repr__(self):
        Item.count += 1
        return 'Item'
x = Item()
r = weakref.ref(x)
del x
print(r() is None)
pool = {Item()}
data = {Item(): 2}
print(Item.count)
"""
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            exec(source, {'__name__':'__main__'})
        self.assertEqual(trace(source)[1], out.getvalue())

    def test_constructor_keeps_identity(self):
        source = """class Box:
    __slots__ = ('value',)
    def __init__(self, value):
        self.value = value
def main():
    x = Box('hello')
    return x
main()
"""
        steps = trace(source)[0]['steps']
        for kind in ['Box', 'str']:
            ids = {o['id'] for s in steps for o in s['heap'] if o['type']==kind}
            self.assertEqual(len(ids), 1)

    def test_snapshot_does_not_call_user_accessors(self):
        source = """class L(list):
    def __getitem__(self, k):
        print('read')
        return super().__getitem__(k)
    def __len__(self):
        print('length')
        return super().__len__()
class D(dict):
    def items(self):
        print('items')
        return super().items()
class Box:
    __slots__ = ('n', '__dict__')
    reads = 0
    def __getattribute__(self, name):
        Box.reads += 1
        return object.__getattribute__(self, name)
x = L([1])
y = D(a=2)
z = Box()
z.n = 3
z.attr = 4
print('done', Box.reads)
"""
        native = io.StringIO()
        with contextlib.redirect_stdout(native):
            exec(source, {'__name__': '__main__'})
        result, output = trace(source)
        self.assertEqual(output, native.getvalue())
        last = result['steps'][-1]
        self.assertEqual(last['statics']['Box.reads']['value'], '0')
        objs = {o['id']: o for o in last['heap']}
        self.assertEqual(objs[last['statics']['x']['id']]['elements'][0]['value'], '1')
        self.assertEqual(objs[last['statics']['y']['id']]['fields'][0]['value']['value'], '2')
        fields = objs[last['statics']['z']['id']]['fields']
        self.assertEqual({f['name']: f['value']['value'] for f in fields}, {'n':'3', 'attr':'4'})

    def test_typed_keys(self):
        steps = trace('d = {1: 3, "1": 5}\nx = 1\nd[1] = 4')[0]['steps']
        changes = [e for s in steps for e in s['events'] if e['type']=='field']
        self.assertEqual([(e['from'], e['to']) for e in changes], [('3','4')])
        self.assertEqual(len({f['name'] for f in steps[-1]['heap'][0]['fields']}), 2)

    @unittest.skipUnless(shutil.which('lldb') and shutil.which('cc'), 'requires LLDB and cc')
    def test_c_object_budget_in_lldb(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / 'trace.json'
            subprocess.run([sys.executable, ROOT/'adapters/c/memviz_c_adapter.py',
                            '--source', ROOT/'samples/c/reference_demo.c',
                            '--out', out, '--max-objects', '1'], check=True)
            trace_data = json.loads(out.read_text(encoding='utf-8'))
        self.assertEqual(trace_data['meta']['truncationReason'], 'max-objects')
        self.assertTrue(any(s.get('objectsOmitted') for s in trace_data['steps']))
        self.assertFalse(any(e['type']=='gc' for s in trace_data['steps']
                             if s.get('objectsOmitted') for e in s['events']))
        self.assertTrue(all(len(step['heap']) <= 1 for step in trace_data['steps']))
        self.assertTrue(any(field['value'].get('type')=='omitted'
                            for step in trace_data['steps'] for obj in step['heap']
                            for field in obj.get('fields', [])))

    def test_c_object_budget(self):
        builder = trace_lldb.TraceBuilder('source.c','source','trace.json',max_objects=1)
        ctx = {'records':{}}
        class CharPointer:
            def GetValueAsUnsigned(self, default): return self.addr
            def GetType(self): return self
            def GetPointeeType(self): return self
            def GetBasicType(self): return 1
            def GetName(self): return 'char*'
            def GetTypeName(self): return 'char*'
            def ReadCStringFromMemory(self, *args): return 'hello'
        ptr = CharPointer()
        api = types.SimpleNamespace(eBasicTypeChar=1,eBasicTypeSignedChar=2,eBasicTypeUnsignedChar=3,
                                    SBError=lambda:types.SimpleNamespace(Success=lambda:True))
        with patch.object(trace_lldb,'lldb',api):
            ptr.addr = 1
            first = builder._encode_pointer(ptr,ptr,ctx)
            ptr.addr = 2
            second = builder._encode_pointer(ptr,ptr,ctx)
            ptr.addr = 1
            self.assertEqual(builder._encode_pointer(ptr,ptr,ctx), first)
        self.assertEqual(first['kind'],'ref')
        self.assertEqual(second['kind'],'primitive')
        self.assertEqual(len(ctx['records']),1)
        self.assertTrue(ctx['objectsOmitted'])
        self.assertEqual(builder.truncation_reason,'max-objects')
        full = {'frames':[], 'heap':list(ctx['records'].values()), 'statics':{}}
        partial = {'frames':[], 'heap':[], 'statics':{}, 'objectsOmitted':True}
        self.assertEqual(builder.diff(full,partial),[])
        self.assertEqual(builder.diff(partial,full),[])


if __name__ == '__main__':
    unittest.main()
