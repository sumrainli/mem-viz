"""LLDB-side driver for the MemViz C adapter.

Run from the wrapper (memviz_c_adapter.py):
    MEMVIZ_C_SOURCE=... MEMVIZ_C_EXE=... MEMVIZ_C_OUT=... \
        lldb -b -o "command script import /path/to/trace_lldb.py"

Collects line breakpoint snapshots (stack frames, locals, globals, malloc
blocks reachable through pointers) and writes the language-neutral trace JSON.
"""

import json
import os
import re
import struct
import sys
import time

import lldb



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
    return None



TYPE_BYTES = {
    "char": 1, "short": 2, "int": 4, "long": 8, "float": 4, "double": 8, "bool": 1,
}


def _basename(path):
    return path.replace("\\", "/").rsplit("/", 1)[-1]


def _canon_type(tname):
    t = tname.replace("const", "").replace("volatile", "").replace("restrict", "").strip()
    unsigned = "unsigned" in t
    t2 = t.replace("unsigned", "").replace("signed", "").strip()
    if "double" in t2:
        return "double", 8, unsigned
    if "float" in t2:
        return "float", 4, unsigned
    if "_Bool" in t2 or "bool" in t2:
        return "bool", 1, unsigned
    if "char" in t2:
        return "char", 1, unsigned
    if "long long" in t2:
        return "long", 8, unsigned
    if "long" in t2:
        return "long", 8, unsigned
    if "short" in t2:
        return "short", 2, unsigned
    if "int" in t2:
        return "int", 4, unsigned
    return "int", 4, unsigned


def _scalar_val_text(val, canon, unsigned):
    if canon == "bool":
        try:
            return "true" if val.GetValueAsUnsigned() else "false"
        except Exception:
            return str(val.GetValue() or "false")
    if canon == "char":
        try:
            n = val.GetValueAsUnsigned() if unsigned else val.GetValueAsSigned()
            return str(n)
        except Exception:
            pass
    s = val.GetValue()
    if s is not None:
        s = s.strip()
        if s and not s.startswith("'"):
            return s
    try:
        if unsigned:
            return str(val.GetValueAsUnsigned())
        return str(val.GetValueAsSigned())
    except Exception:
        return str(s or "0")


def _decode_bytes(raw, canon, unsigned):
    if raw is None:
        return "0"
    if canon == "char":
        fmt, size = ("<B" if unsigned else "<b"), 1
        return str(struct.unpack(fmt, raw[:size])[0])
    if canon == "bool":
        return "true" if raw[0] else "false"
    if canon == "short":
        return str(struct.unpack("<H" if unsigned else "<h", raw[:2])[0])
    if canon == "int":
        return str(struct.unpack("<I" if unsigned else "<i", raw[:4])[0])
    if canon == "long":
        return str(struct.unpack("<Q" if unsigned else "<q", raw[:8])[0])
    if canon == "float":
        return repr(struct.unpack("<f", raw[:4])[0])
    if canon == "double":
        return repr(struct.unpack("<d", raw[:8])[0])
    return "0"


def _val_type_name(val):
    try:
        return val.GetTypeName() or ""
    except Exception:
        return ""


def _is_pointer(val):
    try:
        return bool(val.GetType().IsPointerType())
    except Exception:
        return "*" in _val_type_name(val)


def _is_array(val):
    try:
        return bool(val.GetType().IsArrayType())
    except Exception:
        return "[" in _val_type_name(val)


def _is_aggregate(val):
    try:
        return bool(val.GetType().IsAggregateType())
    except Exception:
        return False


class TraceBuilder:
    def __init__(self, source, exe, out, max_steps=400, max_objects=200):
        self.source = os.path.abspath(source)
        self.source_name = _basename(self.source)
        self.exe = os.path.abspath(exe)
        self.out = os.path.abspath(out)
        self.max_steps = max(1, max_steps)
        self.max_objects = max(1, max_objects)
        self.steps = []
        self.truncated = False
        self.truncation_reason = None
        self.module_name = os.path.splitext(self.source_name)[0]
        self.malloc_blocks = {}          # addr -> requested bytes
        self.addr_ids = {}               # addr -> stable logical id string
        self.next_id = 1
        self.done = False

    def new_id(self):
        nid = str(self.next_id)
        self.next_id += 1
        return nid

    def id_for_addr(self, addr):
        oid = self.addr_ids.get(addr)
        if oid is None:
            oid = self.new_id()
            self.addr_ids[addr] = oid
        return oid

    # ------------------------------------------------------------ value encoding

    def _encode_pointer(self, val, process, ctx, depth=0):
        addr = val.GetValueAsUnsigned(0)
        if addr == 0:
            return {"kind": "null"}
        if depth > 6:
            return {"kind": "primitive", "type": "pointer", "value": "0x%x" % addr}
        try:
            pointee = val.GetType().GetPointeeType()
        except Exception:
            pointee = None
        pname = _val_type_name(val)
        # char* / const char* -> string literal or C string
        if pointee is not None and pointee.GetBasicType() in (lldb.eBasicTypeChar, lldb.eBasicTypeSignedChar, lldb.eBasicTypeUnsignedChar):
            s = None
            try:
                err = lldb.SBError()
                raw = process.ReadCStringFromMemory(addr, 200, err)
                if err.Success() and raw is not None:
                    s = raw
            except Exception:
                s = None
            if s is not None:
                try:
                    text = s if isinstance(s, str) else s.decode("utf-8", "replace")
                except Exception:
                    text = str(s)
                if text and all(31 < ord(ch) < 127 or ord(ch) > 160 for ch in text[:40]):
                    oid = self.id_for_addr(addr)
                    if oid not in ctx["records"]:
                        if not self._admit(ctx):
                            return {"kind": "primitive", "type": "omitted", "value": "…"}
                        ctx["records"][oid] = {"id": oid, "type": "char[]", "kind": "string",
                                               "display": json.dumps(text, ensure_ascii=False)}
                    disp = json.dumps(text, ensure_ascii=False)
                    return {"kind": "ref", "type": "char[]", "id": oid, "display": disp}

        size = self.malloc_blocks.get(addr)
        if size is not None:
            oid = self.id_for_addr(addr)
            if oid in ctx["records"]:
                return {"kind": "ref", "type": _ref_type_for(pointee, pname), "id": oid}
            if not self._admit(ctx):
                return {"kind": "primitive", "type": "omitted", "value": "…"}
            if pointee is not None and _type_is_aggregate(pointee):
                type_name = _clean_pointee_name(pname)
                rec = {"id": oid, "type": type_name, "kind": "object", "fields": []}
                ctx["records"][oid] = rec
                try:
                    deref = val.Dereference()
                    for i in range(deref.GetNumChildren()):
                        child = deref.GetChildAtIndex(i)
                        if child is None or not child.IsValid():
                            continue
                        cname = child.GetName()
                        if not cname or cname.startswith("$"):
                            continue
                        rec["fields"].append({"name": cname, "value": self._encode_value(child, process, ctx, depth + 1)})
                except Exception:
                    pass
                return {"kind": "ref", "type": type_name + "*", "id": oid}
            # pointer to primitive array (malloc)
            if pointee is not None:
                canon, elem_size, unsigned = _canon_type(pointee.GetName())
                count = size // elem_size if elem_size else 0
                count = max(0, min(count, 100))
                rec = {"id": oid, "type": canon + "[]", "kind": "array", "length": count, "elements": []}
                ctx["records"][oid] = rec
                for i in range(count):
                    try:
                        err = lldb.SBError()
                        raw = process.ReadMemory(addr + i * elem_size, elem_size, err)
                        if err.Success() and raw:
                            rec["elements"].append({"kind": "primitive", "type": canon,
                                                    "value": _decode_bytes(raw, canon, unsigned)})
                        else:
                            rec["elements"].append({"kind": "primitive", "type": canon, "value": "?"})
                    except Exception:
                        rec["elements"].append({"kind": "primitive", "type": canon, "value": "?"})
                return {"kind": "ref", "type": canon + "[]", "id": oid}
            return {"kind": "primitive", "type": "pointer", "value": "0x%x" % addr}

        # pointer into stack/static/unknown memory: keep it as a pointer value
        return {"kind": "primitive", "type": "pointer", "value": "0x%x" % addr}

    def _admit(self, ctx):
        if len(ctx["records"]) >= self.max_objects:
            ctx["objectsOmitted"] = True
            self.truncated = True
            self.truncation_reason = "max-objects"
            return False
        return True

    def _encode_value(self, val, process, ctx, depth=0):
        if val is None or not val.IsValid():
            return {"kind": "null"}
        tname = _val_type_name(val)
        if _is_pointer(val):
            return self._encode_pointer(val, process, ctx, depth)
        if _is_array(val) or _is_aggregate(val):
            # nested aggregate inside a heap struct: expose as an object/array box in heap
            oid = self.id_for_addr(val.GetLoadAddress() or id(val))
            if oid in ctx["records"]:
                return {"kind": "ref", "type": tname, "id": oid}
            if not self._admit(ctx):
                return {"kind": "primitive", "type": "omitted", "value": "…"}
            if _is_array(val):
                elem_type = None
                try:
                    elem_type = val.GetType().GetArrayElementType()
                except Exception:
                    pass
                elems = []
                ctx["records"][oid] = {"id": oid, "type": tname, "kind": "array",
                                       "length": val.GetNumChildren(), "elements": elems}
                n = min(val.GetNumChildren(), 100)
                for i in range(n):
                    child = val.GetChildAtIndex(i)
                    elems.append(self._encode_value(child, process, ctx, depth + 1))
                return {"kind": "ref", "type": tname, "id": oid}
            rec = {"id": oid, "type": tname, "kind": "object", "fields": []}
            ctx["records"][oid] = rec
            for i in range(val.GetNumChildren()):
                child = val.GetChildAtIndex(i)
                if child is None or not child.IsValid():
                    continue
                cname = child.GetName()
                if not cname or cname.startswith("$"):
                    continue
                rec["fields"].append({"name": cname, "value": self._encode_value(child, process, ctx, depth + 1)})
            return {"kind": "ref", "type": tname, "id": oid}

        canon, _, unsigned = _canon_type(tname)
        return {"kind": "primitive", "type": canon, "value": _scalar_val_text(val, canon, unsigned)}

    def _flatten(self, prefix, val, process, ctx, out, depth=0):
        """Add frame-local / global entries; aggregates are flattened so they stay in place."""
        if val is None or not val.IsValid() or depth > 3 or len(out) >= 60:
            return
        if _is_pointer(val):
            out.append((prefix, self._encode_pointer(val, process, ctx)))
            return
        if _is_array(val):
            n = min(val.GetNumChildren(), 16)
            for i in range(n):
                child = val.GetChildAtIndex(i)
                if child is not None and child.IsValid():
                    self._flatten("%s[%d]" % (prefix, i), child, process, ctx, out, depth + 1)
            return
        if _is_aggregate(val):
            for i in range(val.GetNumChildren()):
                child = val.GetChildAtIndex(i)
                if child is None or not child.IsValid():
                    continue
                cname = child.GetName()
                if not cname or cname.startswith("$"):
                    continue
                self._flatten("%s.%s" % (prefix, cname), child, process, ctx, out, depth + 1)
            return
        canon, _, unsigned = _canon_type(_val_type_name(val))
        out.append((prefix, {"kind": "primitive", "type": canon, "value": _scalar_val_text(val, canon, unsigned)}))

    # ------------------------------------------------------------ snapshot

    def snapshot(self, thread, top_line):
        ctx = {"records": {}}
        frames = []
        statics = {}
        nframes = thread.GetNumFrames()
        top_user_frame = None
        for i in range(nframes):
            fr = thread.GetFrameAtIndex(i)
            try:
                le = fr.GetLineEntry()
                fs = le.GetFileSpec()
                fname = fs.GetFilename() or ""
                line = le.GetLine()
            except Exception:
                fname, line = "", 0
            if fname != self.source_name:
                continue
            if top_user_frame is None:
                top_user_frame = fr
            method = fr.GetFunctionName() or "<module>"
            locals_ = []
            # arguments always visible
            try:
                args = fr.GetVariables(True, False, False, True)
                for j in range(args.GetSize()):
                    v = args.GetValueAtIndex(j)
                    if v is None or not v.IsValid():
                        continue
                    name = v.GetName()
                    if not name or name.startswith("$"):
                        continue
                    self._flatten(name, v, self.process, ctx, locals_)
                locs = fr.GetVariables(False, True, False, True)
                for j in range(locs.GetSize()):
                    v = locs.GetValueAtIndex(j)
                    if v is None or not v.IsValid():
                        continue
                    name = v.GetName()
                    if not name or name.startswith("$"):
                        continue
                    decl_line = 0
                    try:
                        decl_line = v.GetDeclaration().GetLine()
                    except Exception:
                        decl_line = 0
                    # hide locals before their declaration line / on the yet-unexecuted declaration
                    if decl_line and decl_line >= line:
                        continue
                    self._flatten(name, v, self.process, ctx, locals_)
            except Exception:
                pass
            frames.append({
                "class": self.module_name, "method": method, "line": line,
                "locals": [{"name": n, "value": v} for n, v in locals_],
            })

        if top_user_frame is not None:
            raw_stats = []
            try:
                gv = top_user_frame.GetVariables(False, False, True, False)
                for j in range(gv.GetSize()):
                    v = gv.GetValueAtIndex(j)
                    if v is None or not v.IsValid():
                        continue
                    name = v.GetName()
                    if not name or name.startswith("$") or name in statics:
                        continue
                    self._flatten(name, v, self.process, ctx, raw_stats)
            except Exception:
                pass
            for n, val in raw_stats:
                if n not in statics:
                    statics[n] = val

        heap = []
        for oid in sorted(ctx["records"].keys(), key=lambda x: int(x)):
            if oid in ctx["records"] and len(heap) < self.max_objects:
                heap.append(ctx["records"][oid])
        return frames, heap, statics, ctx.get("objectsOmitted", False)

    # ------------------------------------------------------------ diff

    @staticmethod
    def _vt(v):
        if not v or v.get("kind") == "null":
            return "null"
        if v.get("kind") == "primitive":
            return str(v.get("value", ""))
        return v.get("display") or ("%s #%s" % (v.get("type", "object"), v.get("id", "?")))

    @staticmethod
    def _ev(etype, text, **extra):
        d = {"type": etype, "text": text}
        for k, val in extra.items():
            if val is not None:
                d[k] = val
        return d

    def diff(self, prev, cur):
        cf = cur["frames"]
        if prev is None:
            return [self._ev("start", "进入 " + (cf[0]["method"] if cf else "main") + "（C 程序）")]
        evs = []
        pf = prev["frames"]
        if len(cf) > len(pf):
            callee = cf[0]
            args = ", ".join("%s=%s" % (l["name"], self._vt(l["value"])) for l in callee["locals"][:3])
            evs.append(self._ev("call", "调用 %s(%s)" % (callee["method"], args), frame=0))
        elif len(cf) < len(pf):
            evs.append(self._ev("return", "返回 %s()" % (pf[0]["method"],)))

        if len(cf) == len(pf):
            for fi, (nf, pfr) in enumerate(zip(cf, pf)):
                if nf["method"] != pfr["method"]:
                    continue
                oldmap = {l["name"]: l["value"] for l in pfr["locals"]}
                for l in nf["locals"]:
                    old = oldmap.get(l["name"])
                    if old is None:
                        evs.append(self._ev("local", "新变量 %s = %s" % (l["name"], self._vt(l["value"])),
                                            frame=fi, name=l["name"], to=self._vt(l["value"])))
                    elif old != l["value"]:
                        where = "" if fi == 0 else "（%s 帧）" % nf["method"]
                        evs.append(self._ev("local", "变量 %s%s: %s → %s" % (l["name"], where, self._vt(old), self._vt(l["value"])),
                                            frame=fi, name=l["name"], **{"from": self._vt(old), "to": self._vt(l["value"])}))

        prev_heap = {o["id"]: o for o in prev["heap"]}
        cur_ids = {o["id"] for o in cur["heap"]}
        for o in cur["heap"]:
            p = prev_heap.get(o["id"])
            if p is None:
                if prev.get("objectsOmitted"):
                    continue
                evs.append(self._ev("new", "分配 %s #%s" % (o["type"], o["id"]), id=o["id"]))
                continue
            if o.get("fields") is not None and p.get("fields") is not None:
                old_fields = {f["name"]: f["value"] for f in p["fields"]}
                new_names = set()
                for f in o["fields"]:
                    new_names.add(f["name"])
                    old = old_fields.get(f["name"])
                    if old is None:
                        evs.append(self._ev("field", "%s #%s.%s 新增: %s" % (o["type"], o["id"], f["name"], self._vt(f["value"])),
                                            id=o["id"], field=f["name"], to=self._vt(f["value"])))
                    elif old != f["value"]:
                        evs.append(self._ev("field", "%s #%s.%s: %s → %s" % (o["type"], o["id"], f["name"], self._vt(old), self._vt(f["value"])),
                                            id=o["id"], field=f["name"], **{"from": self._vt(old), "to": self._vt(f["value"])}))
                for name, old in old_fields.items():
                    if name not in new_names:
                        evs.append(self._ev("field", "%s #%s.%s 删除（原 %s）" % (o["type"], o["id"], name, self._vt(old)),
                                            id=o["id"], field=name, **{"from": self._vt(old)}))
            if o.get("elements") is not None and p.get("elements") is not None:
                oe, ne = p["elements"], o["elements"]
                n = min(len(oe), len(ne))
                for i in range(n):
                    if oe[i] != ne[i]:
                        evs.append(self._ev("field", "%s #%s[%d]: %s → %s" % (o["type"], o["id"], i, self._vt(oe[i]), self._vt(ne[i])),
                                            id=o["id"], field=str(i), **{"from": self._vt(oe[i]), "to": self._vt(ne[i])}))
                for i in range(n, len(ne)):
                    evs.append(self._ev("field", "%s #%s 新增元素 [%d] = %s" % (o["type"], o["id"], i, self._vt(ne[i])),
                                        id=o["id"], field=str(i), to=self._vt(ne[i])))
                for i in range(n, len(oe)):
                    evs.append(self._ev("field", "%s #%s 移除元素 [%d]（原 %s）" % (o["type"], o["id"], i, self._vt(oe[i])),
                                        id=o["id"], field=str(i), **{"from": self._vt(oe[i])}))
        for oid, o in prev_heap.items():
            if not cur.get("objectsOmitted") and oid not in cur_ids:
                evs.append(self._ev("gc", "对象 %s #%s 不再可达（可被回收）" % (o["type"], oid), id=oid))

        old_statics = prev.get("statics", {})
        for name, value in cur["statics"].items():
            old = old_statics.get(name)
            if old is None:
                evs.append(self._ev("static", "全局变量 %s = %s" % (name, self._vt(value)), name=name))
            elif old != value:
                evs.append(self._ev("static", "%s: %s → %s" % (name, self._vt(old), self._vt(value)),
                                    name=name, **{"from": self._vt(old), "to": self._vt(value)}))
        return evs


def _type_is_aggregate(sbtype):
    try:
        return bool(sbtype.IsAggregateType())
    except Exception:
        return False


def _clean_pointee_name(pname):
    t = pname.replace("const", "").replace("volatile", "").strip()
    if t.endswith("*"):
        t = t[:-1].strip()
    for kw in ("struct ", "union ", "enum "):
        if t.startswith(kw):
            t = t[len(kw):].strip()
    return t or "object"


def _ref_type_for(pointee, pname):
    if pointee is None:
        return "pointer"
    try:
        if _type_is_aggregate(pointee):
            return _clean_pointee_name(pname) + "*"
        canon, _, _ = _canon_type(pointee.GetName())
        return canon + "[]"
    except Exception:
        return pname


def _write_error(msg):
    path = os.environ.get("MEMVIZ_C_ERR")
    if path:
        try:
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(str(msg))
        except Exception:
            pass


def run_trace(debugger):
    source = os.environ.get("MEMVIZ_C_SOURCE", "")
    exe = os.environ.get("MEMVIZ_C_EXE", "")
    out = os.environ.get("MEMVIZ_C_OUT", "")
    max_steps = int(os.environ.get("MEMVIZ_C_MAX_STEPS", "400"))
    max_objects = int(os.environ.get("MEMVIZ_C_MAX_OBJECTS", "200"))
    started = time.time()

    with open(source, "r", encoding="utf-8") as fh:
        src_text = fh.read()
    lines = src_text.splitlines()

    builder = TraceBuilder(source, exe, out, max_steps=max_steps, max_objects=max_objects)
    debugger.SetAsync(False)
    target = debugger.CreateTarget(builder.exe)
    if not target or not target.IsValid():
        _write_error("无法创建 LLDB target：%s" % builder.exe)
        return

    # one breakpoint per conceivable executable source line
    for idx, line in enumerate(lines, 1):
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("//") or s.startswith("/*") or s.startswith("*"):
            continue
        try:
            target.BreakpointCreateByLocation(builder.source, idx)
        except Exception:
            pass
    try:
        bpm = target.BreakpointCreateByName("malloc")
    except Exception:
        bpm = None
    malloc_bp_id = bpm.GetID() if bpm is not None else -1

    proc = target.LaunchSimple(None, None, os.path.dirname(builder.source))
    if not proc or not proc.IsValid():
        _write_error("启动调试目标失败（%s）" % builder.exe)
        return
    builder.process = proc
    arch = str(target.GetTriple())
    is_arm = ("arm64" in arch) or ("aarch64" in arch)
    arg_reg = "x0" if is_arm else "rdi"
    ret_reg = "x0" if is_arm else "rax"

    err = lldb.SBError()
    error_msg = None
    while True:
        state = proc.GetState()
        if state == lldb.eStateExited:
            break
        if state != lldb.eStateStopped:
            if state == lldb.eStateCrashed or state == lldb.eStateDetached:
                error_msg = "程序异常终止（LLDB state=%s）" % state
            break
        th = proc.GetSelectedThread()
        if th is None or not th.IsValid():
            proc.Continue()
            continue
        reason = th.GetStopReason()
        if reason == lldb.eStopReasonBreakpoint:
            bid = th.GetStopReasonDataAtIndex(0)
            if bid == malloc_bp_id:
                # record size argument, step out to collect the returned address
                user_in_stack = False
                for i in range(th.GetNumFrames()):
                    frx = th.GetFrameAtIndex(i)
                    try:
                        if (frx.GetLineEntry().GetFileSpec().GetFilename() or "") == builder.source_name:
                            user_in_stack = True
                            break
                    except Exception:
                        pass
                if user_in_stack:
                    try:
                        top = th.GetFrameAtIndex(0)
                        reg = top.FindRegister(arg_reg)
                        size = reg.GetValueAsUnsigned() if reg and reg.IsValid() else 0
                        th.StepOut()
                        top2 = th.GetFrameAtIndex(0)
                        reg2 = top2.FindRegister(ret_reg)
                        addr = reg2.GetValueAsUnsigned() if reg2 and reg2.IsValid() else 0
                        if size and size < (1 << 30) and addr:
                            builder.malloc_blocks[addr] = size
                    except Exception:
                        pass
                proc.Continue()
                continue
            # normal source-line breakpoint
            try:
                top = th.GetFrameAtIndex(0)
                stop_line = top.GetLineEntry().GetLine()
            except Exception:
                stop_line = 0
            frames, heap, statics, omitted = builder.snapshot(th, stop_line)
            if frames:
                cur = {
                    "line": frames[0]["line"] or stop_line,
                    "cls": builder.module_name,
                    "method": frames[0]["method"],
                    "frames": frames,
                    "heap": heap,
                    "statics": statics,
                }
                if omitted:
                    cur["objectsOmitted"] = True
                prev = builder.steps[-1] if builder.steps else None
                if not (prev is not None and prev["line"] == cur["line"] and prev["frames"] == cur["frames"]
                        and prev["heap"] == cur["heap"] and prev["statics"] == cur["statics"]):
                    if len(builder.steps) >= builder.max_steps:
                        builder.truncated = True
                        builder.truncation_reason = "max-steps"
                        break
                    cur["index"] = len(builder.steps)
                    cur["events"] = builder.diff(prev, cur)
                    builder.steps.append(cur)
            proc.Continue()
            continue
        if reason == lldb.eStopReasonSignal or reason == lldb.eStopReasonException:
            try:
                error_msg = "程序异常：%s" % th.GetStatus().GetSummary()
            except Exception:
                error_msg = "程序异常终止"
            break
        proc.Continue()

    if builder.truncation_reason == "max-steps":
        try:
            proc.Kill()
        except Exception:
            pass
    if error_msg and not builder.steps:
        _write_error(error_msg)
        return

    meta = {
        "mainClass": builder.source_name,
        "language": "c",
        "adapter": "c-lldb",
        "runtime": "LLDB / " + str(target.GetTriple()),
        "stepCount": len(builder.steps),
        "truncated": builder.truncated,
        "truncationReason": builder.truncation_reason,
        "elapsedMs": int((time.time() - started) * 1000),
        "source": src_text,
        "config": {
            "cellBytes": detect_page_size(),
            "cellUnit": "页",
            "pageBytes": detect_page_size(),
            "arch": "64" if "64" in arch or "arm" in arch or "aarch64" in arch else "32",
            "endianness": sys.byteorder,
            "compressedOops": False,
            "referenceBytes": 8,
            "objectHeaderBytes": 16,     # malloc block metadata (glibc-style chunk header)
            "arrayHeaderBytes": 16,
            "frameHeaderBytes": 16,      # saved frame pointer + return address
            "objectAlignment": 16,
            "typeBytes": {"char": 1, "short": 2, "int": 4, "long": 8, "float": 4, "double": 8, "bool": 1, "pointer": 8},
            "runtime": "native C (via LLDB)",
            "note": ("teaching approximation: byte view uses 1B cells; page view uses simulated pages; pointer 8B; frame header 16B; "
                     "malloc blocks have a 16B block header; globals live in the DATA region; local aggregates are flattened into slots"),
        },
        "regions": [
            {"slot": "stack", "kind": "frames", "tag": "STACK", "name": "栈", "cols": 3},
            {"slot": "heap", "kind": "objects", "tag": "HEAP", "name": "堆", "cols": 4},
            {"slot": "static", "kind": "bindings", "tag": "DATA", "name": "静态区", "cols": 1},
        ],
        "memory": detect_runtime_memory(),
    }
    if error_msg:
        meta["error"] = error_msg
    os.makedirs(os.path.dirname(builder.out), exist_ok=True)
    with open(builder.out, "w", encoding="utf-8") as fh:
        json.dump({"meta": meta, "steps": builder.steps}, fh, ensure_ascii=False, separators=(",", ":"))


def __lldb_init_module(debugger, internal_dict):
    try:
        run_trace(debugger)
    except Exception as exc:
        import traceback
        _write_error(traceback.format_exc())
        raise
