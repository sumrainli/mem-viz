#!/usr/bin/env python3
"""MemViz Python adapter (basic / teaching model).

Traces a single-file Python program line by line with sys.settrace and emits the
language-neutral trace JSON consumed by viewer/index.html.

Usage:
    python3 adapters/python/memviz_py_adapter.py \
        --source samples/python/traverse_demo.py --out out/trace-py-traverse.json \
        [--max-steps 400] [--max-objects 200] [--timeout 10] [--verbose]

Limitations: single file, traced on the main thread, only Python frames in the
source file; primitives are int/float/bool (modelled as one 8-byte value slot);
heap objects cover str / list / tuple / dict / set / frozenset / instances with
__dict__ or __slots__ / closures (function objects with __closure__ cells);
class data attributes are collected into the static zone as "Class.attr".
Wall-clock address values are never exposed: `id` in the trace is a logical ID
allocated on first sight, not a real address. `meta.config` uses the teaching
approximation documented in adapters/README.md.
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import platform
import signal
import sys
import time
import types
import weakref
from datetime import datetime, timezone
from itertools import islice


# isinstance(value, ...) and inspect.is* may consult a user-defined
# value.__class__. Inspect the actual type and its built-in descriptors instead.
ROUTINES = (types.FunctionType, types.MethodType, types.BuiltinFunctionType,
            types.MethodDescriptorType, types.WrapperDescriptorType,
            types.MethodWrapperType, types.ClassMethodDescriptorType)


def _type_name(value):
    return type.__dict__["__name__"].__get__(type(value))


def _class_dict(cls):
    return type.__dict__["__dict__"].__get__(cls)


def detect_page_size():
    """OS memory-management minimum unit (page size)."""
    try:
        v = int(os.sysconf("SC_PAGE_SIZE"))
        if 4096 <= v <= (1 << 20):
            return v
    except Exception:
        pass
    return 4096


def detect_runtime_memory():
    """Runtime-reported ceiling for process memory: cgroup limit, RLIMIT_AS, or physical RAM."""
    try:
        with open("/sys/fs/cgroup/memory.max", encoding="utf-8") as fh:
            raw = fh.read().strip()
        if raw and raw != "max":
            v = int(raw)
            if v > 0:
                return {"maxBytes": v, "source": "容器 cgroup 内存上限"}
    except Exception:
        pass
    try:
        with open("/sys/fs/cgroup/memory/memory.limit_in_bytes", encoding="utf-8") as fh:
            v = int(fh.read().strip())
        if 0 < v < (1 << 60):
            return {"maxBytes": v, "source": "容器 cgroup 内存上限"}
    except Exception:
        pass
    try:
        import resource
        for v in resource.getrlimit(resource.RLIMIT_AS):
            if 0 < v < (1 << 60):
                return {"maxBytes": int(v), "source": "进程地址空间上限（RLIMIT_AS）"}
    except Exception:
        pass
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        size = os.sysconf("SC_PAGE_SIZE")
        if pages > 0 and size > 0:
            return {"maxBytes": int(pages) * int(size), "source": "系统物理内存"}
    except Exception:
        pass
    if sys.platform == "win32":
        import ctypes
        kb = ctypes.c_ulonglong()
        if ctypes.windll.kernel32.GetPhysicallyInstalledSystemMemory(ctypes.byref(kb)) and kb.value:
            return {"maxBytes": kb.value * 1024, "source": "系统已安装物理内存"}
    return None


class StopTrace(Exception):
    """Raised from the trace hook when a step / time limit is hit."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class Model:
    """64-bit teaching sizes. The optional paging view uses the host page size."""

    def __init__(self) -> None:
        page = detect_page_size()
        self.config = {
            "cellBytes": page,
            "cellUnit": "页",
            "pageBytes": page,
            "arch": "64",
            "endianness": sys.byteorder,
            "compressedOops": False,
            "referenceBytes": 8,
            "objectHeaderBytes": 16,
            "arrayHeaderBytes": 32,
            "frameHeaderBytes": 16,
            "objectAlignment": 16,
            "typeBytes": {"int": 8, "float": 8, "bool": 8},
            "runtime": "CPython " + platform.python_version(),
            "note": (
                "teaching approximation: byte view uses 1B cells; page view uses simulated pages; 64-bit reference = 8B; "
                "PyObject header = 16B; list/tuple header simplified to 32B; 16B alignment; "
                "int/float are modelled as one 8B value slot (CPython ints are really objects)"
            ),
        }


class PythonTracer:
    def __init__(self, source_path: str, max_steps: int = 400, max_objects: int = 200,
                 timeout: float = 10.0, verbose: bool = False):
        self.source_path = os.path.abspath(source_path)
        self.max_steps = max(1, max_steps)
        self.max_objects = max(1, max_objects)
        self.timeout = max(0.1, timeout)
        self.verbose = verbose
        self.filename = self.source_path
        self.module_name = os.path.splitext(os.path.basename(source_path))[0]
        self.steps: list[dict] = []
        self.truncated = False
        self.truncation_reason: str | None = None
        self._objects_omitted = False
        self.next_oid = 1
        self.weak_ids: dict[int, tuple[weakref.ref, str]] = {}
        # Lists and dicts cannot be weakly referenced. Keep only integer
        # identities across adjacent snapshots, never the containers themselves.
        self.previous_ids: dict[int, str] = {}
        self.current_ids: dict[int, str] = {}
        self.model = Model()
        self._prev_frame_ids: list[int] = []

    # ------------------------------------------------------------ value model

    def _oid(self, obj: object) -> str:
        key = id(obj)
        entry = self.weak_ids.get(key)
        if entry is not None and entry[0]() is obj:
            return entry[1]
        if key in self.current_ids:
            return self.current_ids[key]
        oid = self.previous_ids.get(key)
        if oid is None:
            oid = str(self.next_oid)
            self.next_oid += 1
        try:
            self.weak_ids[key] = (weakref.ref(obj), oid)
        except TypeError:
            self.current_ids[key] = oid
        return oid

    def _key_label(self, key: object) -> str:
        # Reserve brackets for typed keys, escaping collisions in string keys.
        if type(key) is str:
            return '\\' + key if key.startswith(('[', '\\')) else key
        if key is None or any(type(key) is t for t in (int, float, bool, bytes)):
            return f'[{_type_name(key)}:{key!r}]'
        return f'[{_type_name(key)}#{self._oid(key)}]'

    def _primitive(self, v: object) -> dict | None:
        if type(v) is bool:
            return {"kind": "primitive", "type": "bool", "value": "True" if v else "False"}
        if type(v) is int:
            return {"kind": "primitive", "type": "int", "value": str(v)}
        if type(v) is float:
            return {"kind": "primitive", "type": "float", "value": repr(v)}
        return None

    @staticmethod
    def _instance_attrs(v: object) -> list[tuple[str, object]] | None:
        """Read only the actual instance dictionary and native slot storage."""
        out: list[tuple[str, object]] = []
        seen: set[str] = set()
        has_storage = False
        for cls in type.__dict__["__mro__"].__get__(type(v)):
            namespace = _class_dict(cls)
            storage = namespace.get("__dict__")
            if type(storage) is types.GetSetDescriptorType:
                attrs = storage.__get__(v)
                if type(attrs) is dict:
                    has_storage = True
                    for name, val in attrs.items():
                        if type(name) is str and not name.startswith("__") and name not in seen:
                            out.append((name, val))
                            seen.add(name)
            if "__slots__" not in namespace:
                continue
            has_storage = True
            for name, slot in namespace.items():
                if type(slot) is not types.MemberDescriptorType or name in seen or name.startswith("__"):
                    continue
                try:
                    out.append((name, slot.__get__(v)))
                    seen.add(name)
                except AttributeError:  # not initialized yet
                    pass
        return out if has_storage else None

    def _is_closure(self, v: object) -> bool:
        return type(v) is types.FunctionType and bool(v.__closure__)

    def _is_ordinary_value(self, v: object) -> bool:
        """Module globals / locals filter: skip modules, classes, and non-closure routines."""
        if issubclass(type(v), (types.ModuleType, type)):
            return False
        if issubclass(type(v), ROUTINES):
            return self._is_closure(v)
        return True

    def _omitted(self) -> dict:
        self._objects_omitted = True
        return {"kind": "primitive", "type": "omitted", "value": "…"}

    def _encode(self, v: object, heap: dict[str, dict]) -> dict:
        if v is None:
            return {"kind": "null"}
        prim = self._primitive(v)
        if prim is not None:
            return prim

        cls = type(v)
        if issubclass(cls, str):
            oid = self._oid(v)
            display = json.dumps(str.__str__(v), ensure_ascii=False)
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                heap[oid] = {
                    "id": oid,
                    "type": "str",
                    "kind": "string",
                    "display": display,
                }
            return {"kind": "ref", "type": "str", "id": oid,
                    "display": display}

        if issubclass(cls, (list, tuple)):
            base = list if issubclass(cls, list) else tuple
            oid = self._oid(v)
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                rec = {"id": oid, "type": _type_name(v), "kind": "array",
                       "length": base.__len__(v), "elements": []}
                heap[oid] = rec
                rec["elements"] = [self._encode(e, heap) for e in base.__getitem__(v, slice(100))]
            return {"kind": "ref", "type": _type_name(v), "id": oid}

        if issubclass(cls, (set, frozenset)):
            base = set if issubclass(cls, set) else frozenset
            oid = self._oid(v)
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                rec = {"id": oid, "type": _type_name(v), "kind": "set",
                       "length": base.__len__(v), "elements": []}
                heap[oid] = rec
                # sets are unordered: sort by a stable key so step-to-step diffs stay readable
                ordered = sorted(base.__iter__(v), key=lambda x: (_type_name(x), self._key_label(x)))
                rec["elements"] = [self._encode(e, heap) for e in ordered[:100]]
            return {"kind": "ref", "type": _type_name(v), "id": oid}

        if issubclass(cls, dict):
            oid = self._oid(v)
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                rec = {"id": oid, "type": "dict", "kind": "object", "fields": []}
                heap[oid] = rec
                for k, val in islice(dict.items(v), 40):
                    rec["fields"].append({"name": self._key_label(k), "value": self._encode(val, heap)})
            return {"kind": "ref", "type": "dict", "id": oid}

        # closures: a function object with __closure__ cells becomes a heap object whose
        # fields are the free variables (shared cell storage), not a plain opaque function.
        if self._is_closure(v):
            oid = self._oid(v)
            ftype = "function " + v.__name__
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                rec = {"id": oid, "type": ftype, "kind": "object", "fields": []}
                heap[oid] = rec
                for name, cell in zip(v.__code__.co_freevars, v.__closure__ or ()):
                    try:
                        val = cell.cell_contents
                    except ValueError:          # empty cell (not yet bound)
                        continue
                    rec["fields"].append({"name": "cell " + name, "value": self._encode(val, heap)})
            return {"kind": "ref", "type": "function", "id": oid, "display": v.__name__ + "()"}

        if not self._is_ordinary_value(v):
            return {"kind": "primitive", "type": _type_name(v), "value": "<" + _type_name(v) + ">"}

        # user-defined instance: __dict__ attrs + __slots__ attrs
        attrs = self._instance_attrs(v)
        if attrs is not None:
            oid = self._oid(v)
            if oid not in heap:
                if len(heap) >= self.max_objects:
                    return self._omitted()
                rec = {"id": oid, "type": _type_name(v), "kind": "object", "fields": []}
                heap[oid] = rec
                for name, val in attrs[:40]:
                    rec["fields"].append({"name": name, "value": self._encode(val, heap)})
            return {"kind": "ref", "type": _type_name(v), "id": oid}

        # fallback: keep the program runnable / trace readable
        text = '<' + _type_name(v) + '>'
        return {"kind": "primitive", "type": _type_name(v), "value": text}

    # ------------------------------------------------------------ snapshots

    def _frame_chain(self, frame) -> list:
        chain = []
        cur = frame
        while cur is not None:
            if os.path.abspath(cur.f_code.co_filename) != self.filename:
                break
            chain.append(cur)
            cur = cur.f_back
        return chain

    def _visible_locals(self, frame) -> list[tuple[str, object]]:
        if frame.f_code.co_name == "<module>":
            return []
        out = []
        for name, val in frame.f_locals.items():
            if name.startswith("__") and name.endswith("__"):
                continue
            if not self._is_ordinary_value(val):
                continue
            out.append((name, val))
        return out

    def _snapshot(self, frame) -> tuple[list[dict], list[dict], dict, list[int]]:
        self._objects_omitted = False
        self.weak_ids = {k: v for k, v in self.weak_ids.items() if v[0]() is not None}
        self.current_ids = {}
        heap: dict[str, dict] = {}
        frames = []
        frame_ids = []
        for fr in self._frame_chain(frame):
            frame_ids.append(id(fr))
            name = fr.f_code.co_name
            method = name if name != "<module>" else "<module>"
            locals_ = [{"name": n, "value": self._encode(v, heap)}
                       for n, v in self._visible_locals(fr)]
            frames.append({
                "class": self.module_name,
                "method": method,
                "line": fr.f_lineno,
                "locals": locals_,
            })

        statics = {}
        g = frame.f_globals
        for name, val in g.items():
            if name.startswith("__") and name.endswith("__"):
                continue
            if issubclass(type(val), type):
                # User-defined class data attributes -> static zone as "Class.attr".
                namespace = _class_dict(val)
                if namespace.get("__module__") != "__main__":
                    continue
                for cname, cval in namespace.items():
                    if cname.startswith("__"):
                        continue
                    if issubclass(type(cval), (ROUTINES, type, types.ModuleType, property, staticmethod,
                                               classmethod, types.MemberDescriptorType, types.GetSetDescriptorType)):
                        continue
                    statics[f"{name}.{cname}"] = self._encode(cval, heap)
                continue
            if not self._is_ordinary_value(val):
                continue
            statics[name] = self._encode(val, heap)

        heap_list = [heap[k] for k in sorted(heap, key=lambda x: int(x))]
        return frames, heap_list, statics, frame_ids

    # ------------------------------------------------------------ diffs / events

    @staticmethod
    def _val_text(v: dict) -> str:
        if not v or v.get("kind") == "null":
            return "null"
        if v.get("kind") == "primitive":
            return str(v.get("value", ""))
        return v.get("display") or f'{v.get("type", "object")} #{v.get("id", "?")}'

    @staticmethod
    def _ev(etype: str, text: str, **extra) -> dict:
        d = {"type": etype, "text": text}
        for k, val in extra.items():
            if val is not None:
                d[k] = val
        return d

    def _diff(self, prev: dict | None, cur: dict,
              prev_ids: list[int] | None, cur_ids: list[int]) -> list[dict]:
        frames = cur["frames"]
        if prev is None:
            return [self._ev("start", "进入 " + frames[0]["method"] + "（Python 模块）")]
        evs: list[dict] = []
        pf, cf = prev["frames"], cur["frames"]
        pids = prev_ids or []

        pushed = False
        returned = False
        if cur_ids != pids:
            if len(cur_ids) > len(pids) and cur_ids[len(cur_ids) - len(pids):] == pids:
                pushed = True
            elif len(cur_ids) < len(pids) and pids[len(pids) - len(cur_ids):] == cur_ids:
                returned = True
            elif cur_ids[0] not in pids:
                pushed = True
            elif pids and pids[0] not in cur_ids:
                returned = True

        if pushed:
            callee = cf[0]
            args = ", ".join(f'{l["name"]}={self._val_text(l["value"])}' for l in callee["locals"][:3])
            evs.append(self._ev("call", f'调用 {callee["method"]}({args})', frame=0))
        elif returned:
            evs.append(self._ev("return", f'返回 {pf[0]["method"]}()'))

        # Diff locals per frame identity: works for plain lines, calls (new frame has no old
        # counterpart), and returns (the caller may have just received a return value).
        prev_frames_by_id = {fid: fr for fid, fr in zip(pids, pf)}
        for fi, (nf, fid) in enumerate(zip(cf, cur_ids)):
            pframe = prev_frames_by_id.get(fid)
            if pframe is None:
                continue
            oldmap = {l["name"]: l["value"] for l in pframe["locals"]}
            for l in nf["locals"]:
                old = oldmap.get(l["name"])
                if old is None:
                    evs.append(self._ev("local", f'新变量 {l["name"]} = {self._val_text(l["value"])}',
                                        frame=fi, name=l["name"], to=self._val_text(l["value"])))
                elif old != l["value"]:
                    where = "" if fi == 0 else f'（{nf["method"]} 帧）'
                    evs.append(self._ev("local",
                                        f'变量 {l["name"]}{where}: {self._val_text(old)} → {self._val_text(l["value"])}',
                                        frame=fi, name=l["name"],
                                        **{"from": self._val_text(old), "to": self._val_text(l["value"])}))

        prev_heap = {o["id"]: o for o in prev["heap"]}
        for o in cur["heap"]:
            p = prev_heap.get(o["id"])
            if p is None:
                if prev.get("objectsOmitted"):
                    continue
                evs.append(self._ev("new", f'创建 {o["type"]} #{o["id"]}', id=o["id"]))
                continue
            if o.get("fields") is not None and p.get("fields") is not None:
                old_fields = {f["name"]: f["value"] for f in p["fields"]}
                new_names = set()
                for f in o["fields"]:
                    new_names.add(f["name"])
                    old = old_fields.get(f["name"])
                    if old is None:
                        # dict: new key / newly visible field
                        evs.append(self._ev("field",
                                            f'{o["type"]} #{o["id"]}.{f["name"]} 新增: '
                                            f'{self._val_text(f["value"])}',
                                            id=o["id"], field=f["name"],
                                            to=self._val_text(f["value"])))
                    elif old != f["value"]:
                        evs.append(self._ev("field",
                                            f'{o["type"]} #{o["id"]}.{f["name"]}: '
                                            f'{self._val_text(old)} → {self._val_text(f["value"])}',
                                            id=o["id"], field=f["name"],
                                            **{"from": self._val_text(old), "to": self._val_text(f["value"])}))
                for name, old in old_fields.items():
                    if name not in new_names:
                        evs.append(self._ev("field",
                                            f'{o["type"]} #{o["id"]}.{name} 删除（原 {self._val_text(old)}）',
                                            id=o["id"], field=name, **{"from": self._val_text(old)}))
            if o.get("elements") is not None and p.get("elements") is not None:
                old_els, new_els = p["elements"], o["elements"]
                n = min(len(old_els), len(new_els))
                for i in range(n):
                    a, b = old_els[i], new_els[i]
                    if a != b:
                        evs.append(self._ev("field",
                                            f'{o["type"]} #{o["id"]}[{i}]: '
                                            f'{self._val_text(a)} → {self._val_text(b)}',
                                            id=o["id"], field=str(i),
                                            **{"from": self._val_text(a), "to": self._val_text(b)}))
                for i in range(n, len(new_els)):
                    evs.append(self._ev("field",
                                        f'{o["type"]} #{o["id"]} 新增元素 [{i}] = {self._val_text(new_els[i])}',
                                        id=o["id"], field=str(i), to=self._val_text(new_els[i])))
                for i in range(n, len(old_els)):
                    evs.append(self._ev("field",
                                        f'{o["type"]} #{o["id"]} 移除元素 [{i}]（原 {self._val_text(old_els[i])}）',
                                        id=o["id"], field=str(i), **{"from": self._val_text(old_els[i])}))

        live_ids = {x["id"] for x in cur["heap"]}
        for oid, o in prev_heap.items():
            if not cur.get("objectsOmitted") and oid not in live_ids:
                evs.append(self._ev("gc", f'对象 {o["type"]} #{oid} 不再可达（可被回收）', id=oid))

        old_statics = prev.get("statics", {})
        for name, value in cur["statics"].items():
            old = old_statics.get(name)
            if old is None:
                evs.append(self._ev("static", f'全局变量 {name} = {self._val_text(value)}', name=name))
            elif old != value:
                evs.append(self._ev("static",
                                    f'{name}: {self._val_text(old)} → {self._val_text(value)}',
                                    name=name, **{"from": self._val_text(old), "to": self._val_text(value)}))
        return evs

    # ------------------------------------------------------------ tracing

    def _record(self, frame, from_return: bool = False) -> None:
        frames, heap, statics, frame_ids = self._snapshot(frame)
        if not frames:
            return
        line = frame.f_lineno
        prev = self.steps[-1] if self.steps else None
        if prev is not None:
            # At a return event the call result is not assigned in the caller yet, so a
            # freshly created object may temporarily look unreachable. Skip that transient
            # parent snapshot; the next line event captures the assignment atomically.
            if from_return and frame.f_code.co_name != "<module>" and len(heap) < len(prev["heap"]):
                return
            # return events can produce the same parent snapshot as a following line event
            if (prev["line"] == line and prev["frames"] == frames
                    and prev["heap"] == heap and prev["statics"] == statics):
                self._prev_frame_ids = frame_ids
                return
        if len(self.steps) >= self.max_steps:
            self.truncated = True
            self.truncation_reason = "max-steps"
            raise StopTrace("max-steps")
        cur = {
            "line": frame.f_lineno,
            "cls": self.module_name,
            "method": frames[0]["method"],
            "frames": frames,
            "heap": heap,
            "statics": statics,
        }
        if self._objects_omitted:
            cur["objectsOmitted"] = True
            self.truncated = True
            self.truncation_reason = "max-objects"
        cur["index"] = len(self.steps)
        cur["events"] = self._diff(prev, cur, self._prev_frame_ids, frame_ids)
        self._prev_frame_ids = frame_ids
        # Discarded return snapshots can temporarily hide a constructor
        # result. Advance the ID window only when the snapshot is published.
        self.previous_ids = self.current_ids
        self.steps.append(cur)
        if self.verbose:
            print(f'#{cur["index"]:>3} L{cur["line"]} {cur["method"]}'
                  f' frames={len(frames)} heap={len(heap)}', file=sys.stderr)

    @staticmethod
    def _is_class_body(frame) -> bool:
        # Class bodies (code name = class name) and module code have no CO_OPTIMIZED;
        # regular functions have it set. We skip class-body frames altogether.
        return (frame.f_code.co_name != "<module>"
                and (frame.f_code.co_flags & inspect.CO_OPTIMIZED) == 0)

    def _trace(self, frame, event, arg):
        try:
            if os.path.abspath(frame.f_code.co_filename) != self.filename:
                return None
            if self._is_class_body(frame):
                return None
            if event == "line":
                self._record(frame)
            elif event == "return":
                # A line event precedes execution. Capture a final write while the
                # frame still exists, including at module exit. _record deduplicates.
                self._record(frame)
                parent = frame.f_back
                if (parent is not None and frame.f_code.co_name != "<module>"
                        and os.path.abspath(parent.f_code.co_filename) == self.filename
                        and not self._is_class_body(parent)):
                    # Capture the pop right when it happens: Python does not emit another
                    # line event on the caller for single-line `return f(...)` chains.
                    self._record(parent, from_return=True)
            return self._trace
        except StopTrace:
            raise
        except Exception as exc:  # never crash the user program because of tracing
            if self.verbose:
                print(f"[memviz] trace error: {exc}", file=sys.stderr)
            return self._trace

    def _alarm(self, signum, frame):
        self.truncated = True
        self.truncation_reason = "timeout"
        raise StopTrace("timeout")

    def run(self) -> dict:
        with open(self.source_path, "r", encoding="utf-8") as fh:
            source = fh.read()

        glb = {
            "__name__": "__main__",
            "__file__": self.source_path,
            "__builtins__": __builtins__,
        }
        try:
            code = compile(source, self.source_path, "exec")
        except SyntaxError as exc:
            print(f"{self.source_path}:{exc.lineno}: SyntaxError: {exc.msg}", file=sys.stderr)
            raise SystemExit(1)

        started = time.time()
        old_handler = None
        can_alarm = hasattr(signal, "setitimer") and hasattr(signal, "SIGALRM")
        if can_alarm:
            old_handler = signal.signal(signal.SIGALRM, self._alarm)
            signal.setitimer(signal.ITIMER_REAL, self.timeout)
        exit_code = 0
        sys.settrace(self._trace)
        try:
            exec(code, glb)
        except StopTrace:
            pass
        except SystemExit as exc:
            sys.settrace(None)
            if isinstance(exc.code, int):
                exit_code = int(exc.code)
                if exit_code:
                    print(f"目标程序退出码 {exit_code}", file=sys.stderr)
            elif exc.code is not None:
                exit_code = 1
                print(exc.code, file=sys.stderr)
        except BaseException as exc:
            sys.settrace(None)
            if can_alarm:
                signal.setitimer(signal.ITIMER_REAL, 0)
                if old_handler is not None:
                    signal.signal(signal.SIGALRM, old_handler)
            print(f"{self.source_path}: runtime error: {type(exc).__name__}: {exc}", file=sys.stderr)
            raise SystemExit(1)
        finally:
            sys.settrace(None)
            if can_alarm:
                signal.setitimer(signal.ITIMER_REAL, 0)
                if old_handler is not None:
                    signal.signal(signal.SIGALRM, old_handler)

        meta = {
            "mainClass": os.path.basename(self.source_path),
            "language": "python",
            "adapter": "python-settrace",
            "runtime": platform.python_version(),
            "stepCount": len(self.steps),
            "truncated": self.truncated,
            "truncationReason": self.truncation_reason,
            "elapsedMs": int((time.time() - started) * 1000),
            "source": source,
            "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
            "config": self.model.config,
            "regions": [
                {"slot": "stack", "kind": "frames", "tag": "STACK", "name": "调用栈", "cols": 3},
                {"slot": "heap", "kind": "objects", "tag": "HEAP", "name": "堆", "cols": 4},
                {"slot": "static", "kind": "bindings", "tag": "GLOBAL", "name": "全局区", "cols": 1},
            ],
            "memory": detect_runtime_memory(),
        }
        if self.truncation_reason == 'timeout':
            meta['timeoutSeconds'] = self.timeout
        if self.truncation_reason not in ('max-steps', 'timeout'):
            meta['exitCode'] = exit_code
        return {"meta": meta, "steps": self.steps}


def main() -> None:
    ap = argparse.ArgumentParser(description="MemViz Python adapter (basic)")
    ap.add_argument("--source", required=True, help="single-file Python source to trace")
    ap.add_argument("--out", required=True, help="output trace JSON path")
    ap.add_argument("--max-steps", type=int, default=400)
    ap.add_argument("--max-objects", type=int, default=200)
    ap.add_argument("--timeout", type=float, default=10.0, help="wall-clock limit in seconds")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    if not os.path.isfile(args.source):
        print(f"source not found: {args.source}", file=sys.stderr)
        raise SystemExit(2)
    tracer = PythonTracer(args.source, max_steps=args.max_steps,
                          max_objects=args.max_objects, timeout=args.timeout,
                          verbose=args.verbose)
    trace = tracer.run()
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(trace, fh, ensure_ascii=False, separators=(",", ":"))
    exit_code = trace["meta"].get("exitCode", 0)
    if exit_code:
        # Preserve the full target exit code in the trace even when the host
        # would wrap it to zero (for example, exit 256 on POSIX).
        raise SystemExit(exit_code if 0 < exit_code <= 255 else 1)
    print(f'traced {trace["meta"]["mainClass"]}: {trace["meta"]["stepCount"]} steps'
          + (" (truncated)" if trace["meta"]["truncated"] else ""), file=sys.stderr)


if __name__ == "__main__":
    main()
