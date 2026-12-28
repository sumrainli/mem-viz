package memviz;

import com.sun.jdi.Bootstrap;
import com.sun.jdi.Location;
import com.sun.jdi.Method;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.StackFrame;
import com.sun.jdi.ThreadReference;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;
import com.sun.jdi.event.Event;
import com.sun.jdi.event.EventQueue;
import com.sun.jdi.event.EventSet;
import com.sun.jdi.event.MethodEntryEvent;
import com.sun.jdi.event.StepEvent;
import com.sun.jdi.VMDisconnectedException;
import com.sun.jdi.request.EventRequest;
import com.sun.jdi.request.EventRequestManager;
import com.sun.jdi.request.MethodEntryRequest;
import com.sun.jdi.request.StepRequest;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;
import java.io.IOException;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * CLI entry point of the tracer.
 *
 * Usage: java --add-modules jdk.jdi -cp out/adapter-classes memviz.Tracer \
 *          --source samples/ReferenceDemo.java --out out/trace.json [--class Main] [--max-steps 400]
 *
 * It compiles the source, launches it under JDWP, attaches through JDI,
 * single-steps line by line and records a memory snapshot per step.
 */
public class Tracer {

    public static void main(String[] args) throws Exception {
        Map<String, String> opts = parseArgs(args);
        String sourceArg = opts.get("source");
        if (sourceArg == null) {
            System.err.println("usage: Tracer --source <file.java> --out <trace.json> [--class Main] [--max-steps 400]");
            System.exit(1);
        }
        Path sourcePath = Path.of(sourceArg);
        Path outPath = Path.of(opts.getOrDefault("out", "trace.json"));
        int maxSteps = Integer.parseInt(opts.getOrDefault("max-steps", "400"));
        boolean verbose = opts.containsKey("verbose");
        List<String> jvmArgs = new ArrayList<>();
        String jvmArgsOpt = opts.get("jvm-args");
        if (jvmArgsOpt != null && !jvmArgsOpt.isBlank()) {
            for (String a : jvmArgsOpt.trim().split("\\s+")) jvmArgs.add(a);
        }
        String source = Files.readString(sourcePath, StandardCharsets.UTF_8);
        String mainClass = opts.getOrDefault("class", detectMainClass(source));

        Path work = Files.createTempDirectory("memviz-");
        Path srcDir = Files.createDirectories(work.resolve("src"));
        Path classesDir = Files.createDirectories(work.resolve("classes"));
        Path srcFile = srcDir.resolve(mainClass + ".java");
        Files.writeString(srcFile, source, StandardCharsets.UTF_8);

        if (!compile(srcFile, classesDir)) {
            System.err.println("编译失败");
            System.exit(2);
        }

        Snapshotter snapshotter = new Snapshotter(verbose, classesDir);
        int port;
        try (ServerSocket ss = new ServerSocket(0)) {
            port = ss.getLocalPort();
        }

        Path log = work.resolve("debuggee.log");
        Path errors = work.resolve("debuggee.err");
        String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        Map<String, Object> vmConfig = probeConfig(javaBin, jvmArgs);

        List<String> cmd = new ArrayList<>();
        cmd.add(javaBin);
        cmd.add("-Dstdout.encoding=UTF-8");
        cmd.add("-Dstderr.encoding=UTF-8");
        cmd.addAll(jvmArgs);
        cmd.add("-agentlib:jdwp=transport=dt_socket,server=y,quiet=y,suspend=y,address=127.0.0.1:" + port);
        cmd.add("-cp");
        cmd.add(classesDir.toString());
        cmd.add(mainClass);
        Process proc = new ProcessBuilder(cmd)
                .redirectError(errors.toFile())
                .redirectOutput(log.toFile())
                .start();

        VirtualMachine vm = attach(port, proc);
        if (vm == null) {
            System.err.println("无法通过 JDWP 连接到调试目标，目标日志：");
            System.err.println(Files.readString(log));
            System.err.println(Files.readString(errors));
            proc.destroyForcibly();
            System.exit(3);
        }

        EventRequestManager erm = vm.eventRequestManager();
        MethodEntryRequest mer = erm.createMethodEntryRequest();
        mer.addClassFilter(mainClass);
        mer.setSuspendPolicy(EventRequest.SUSPEND_ALL);
        mer.enable();

        EventQueue queue = vm.eventQueue();
        vm.resume();

        List<Map<String, Object>> steps = new ArrayList<>();
        Snapshot prev = null;
        ReferenceType mainRt = null;
        boolean truncated = false;
        int stepIndex = 0;

        outer:
        while (true) {
            EventSet es;
            try {
                es = queue.remove();
            } catch (VMDisconnectedException e) {
                if (verbose) System.err.println("[trace] disconnected while waiting, steps=" + stepIndex);
                break;
            }
            if (verbose) {
                StringBuilder sb = new StringBuilder("[trace] eventset:");
                for (Event ev : es) sb.append(' ').append(ev.getClass().getSimpleName());
                System.err.println(sb);
            }
            for (Event ev : es) {
                if (ev instanceof MethodEntryEvent me) {
                    Method m = me.method();
                    if (!m.name().equals("main") || !m.declaringType().name().equals(mainClass)) continue;
                    mer.disable();
                    mainRt = m.declaringType();
                    ThreadReference t = me.thread();
                    StepRequest sr = erm.createStepRequest(t, StepRequest.STEP_LINE, StepRequest.STEP_INTO);
                    for (String ex : List.of("java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*")) {
                        sr.addClassExclusionFilter(ex);
                    }
                    sr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
                    sr.enable();
                    try {
                        Snapshot snap = snapshotter.capture(t, mainRt, stepIndex);
                        steps.add(toStep(stepIndex++, prev, snap, true));
                        prev = snap;
                    } catch (Exception ex) {
                        System.err.println("首帧快照失败: " + ex);
                    }
                } else if (ev instanceof StepEvent se) {
                    if (verbose) System.err.println("[trace] step " + se.location() + " depth=" + se.thread().frameCount());
                    if (stepIndex >= maxSteps) {
                        truncated = true;
                        break outer;
                    }
                    try {
                        Snapshot snap = snapshotter.capture(se.thread(), mainRt, stepIndex);
                        steps.add(toStep(stepIndex++, prev, snap, false));
                        prev = snap;
                    } catch (Exception ex) {
                        System.err.println("快照失败: " + ex);
                    }
                }
            }
            try {
                es.resume();
            } catch (VMDisconnectedException e) {
                if (verbose) System.err.println("[trace] disconnected on resume, steps=" + stepIndex);
                break;
            }
        }
        if (verbose) System.err.println("[trace] loop end, steps=" + stepIndex);

        // JDI cannot see the operand stack. Right after a constructor/method returns,
        // a fresh object may stay "invisible" for one step before it is stored into a local.
        // Bridge such objects so the viewer does not show them vanishing and reappearing.
        bridgeOperandStack(steps);

        if (truncated) proc.destroyForcibly();
        if (!proc.waitFor(2, TimeUnit.SECONDS)) {
            proc.destroyForcibly();
            throw new IOException("被追踪的程序未正常退出");
        }
        Files.copy(log, System.out);
        System.out.flush();
        Files.copy(errors, System.err);
        boolean failed = !truncated && proc.exitValue() != 0;

        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("mainClass", mainClass);
        meta.put("language", "java");
        meta.put("adapter", "java-jdi");
        List<Map<String, Object>> regions = new ArrayList<>();
        regions.add(region("stack", "frames", "STACK", "线程栈", 3));
        regions.add(region("heap", "objects", "HEAP", "堆", 4));
        regions.add(region("static", "bindings", "META", "元空间", 1));
        meta.put("regions", regions);
        meta.put("stepCount", steps.size());
        // Reaching the object budget limits observation only. The debuggee
        // must still finish normally, including its stdout and exit status.
        boolean omitted = steps.stream().anyMatch(s -> Boolean.TRUE.equals(s.get("objectsOmitted")));
        meta.put("truncated", truncated || omitted);
        if (truncated) meta.put("truncationReason", "max-steps");
        else {
            if (omitted) meta.put("truncationReason", "max-objects");
            meta.put("exitCode", proc.exitValue());
        }
        meta.put("source", source);
        meta.put("generatedAt", Instant.now().toString());
        Object maxMemory = vmConfig.remove("_maxMemoryBytes");
        if (maxMemory != null) {
            Map<String, Object> memory = new LinkedHashMap<>();
            memory.put("maxBytes", maxMemory);
            memory.put("source", "JVM 最大堆 -Xmx（MaxHeapSize）");
            meta.put("memory", memory);
        }
        meta.put("config", vmConfig);
        Map<String, Object> trace = new LinkedHashMap<>();
        trace.put("meta", meta);
        trace.put("steps", steps);
        if (outPath.toAbsolutePath().getParent() != null) {
            Files.createDirectories(outPath.toAbsolutePath().getParent());
        }
        Files.writeString(outPath, Json.write(trace), StandardCharsets.UTF_8);
        if (failed) {
            System.err.println("目标程序退出码 " + proc.exitValue());
            System.exit(4);
        }
        System.err.println("steps=" + steps.size() + " truncated=" + meta.get("truncated") + " -> " + outPath.toAbsolutePath());
    }

    /**
     * Probes the real JVM configuration with the same arguments the target runs with
     * (java -XX:+PrintFlagsFinal -version) and derives object layout sizes from it.
     */

    private static int probePageSize() {
        try {
            Process p = new ProcessBuilder("getconf", "PAGESIZE").redirectErrorStream(true).start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim();
            p.waitFor(2, TimeUnit.SECONDS);
            int v = Integer.parseInt(out);
            if (v >= 4096 && v <= (1 << 20)) return v;
        } catch (Exception ignored) {
        }
        return 4096;
    }

    private static Map<String, Object> region(String slot, String kind, String tag, String name, int cols) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("slot", slot);
        r.put("kind", kind);
        r.put("tag", tag);
        r.put("name", name);
        r.put("cols", cols);
        return r;
    }

    private static Map<String, Object> probeConfig(String javaBin, List<String> jvmArgs) {
        Map<String, String> flags = new HashMap<>();
        try {
            List<String> cmd = new ArrayList<>();
            cmd.add(javaBin);
            cmd.addAll(jvmArgs);
            cmd.add("-XX:+PrintFlagsFinal");
            cmd.add("-version");
            Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
            p.waitFor(8, TimeUnit.SECONDS);
            Pattern fp = Pattern.compile("^\\s*(?:bool|intx|uintx|int|uint|size_t|uint64_t|int64_t)\\s+(\\w+)\\s*:?=\\s*(\\S+)");
            for (String line : out.split("\\R")) {
                Matcher m = fp.matcher(line);
                if (m.find()) flags.put(m.group(1), m.group(2));
            }
        } catch (Exception ignored) {
        }

        boolean is64 = "64".equals(System.getProperty("sun.arch.data.model"));
        boolean coops = !"false".equals(flags.getOrDefault("UseCompressedOops", is64 ? "true" : "false"));
        // A 64-bit JVM may compress class pointers even with ordinary oops disabled.
        boolean ccp = !"false".equals(flags.getOrDefault("UseCompressedClassPointers", Boolean.toString(coops)));
        int align = 8;
        try {
            int a = Integer.parseInt(flags.getOrDefault("ObjectAlignmentInBytes", "8"));
            if (a >= 8 && (a & (a - 1)) == 0) align = a;
        } catch (Exception ignored) {
        }
        int word = is64 ? 8 : 4;
        int mark = word;                      // mark word
        int klass = ccp ? 4 : word;           // klass pointer
        int ref = coops ? 4 : word;           // reference (oop) width
        int objHeader = mark + klass;
        int arrHeader = mark + klass + 4;     // + array length (int)

        int pageBytes = probePageSize();
        Map<String, Object> c = new LinkedHashMap<>();
        c.put("cellBytes", pageBytes);
        c.put("cellUnit", "页");
        c.put("pageBytes", pageBytes);
        c.put("arch", is64 ? "64" : "32");
        c.put("compressedOops", coops);
        c.put("compressedClassPointers", ccp);
        c.put("objectAlignment", align);
        c.put("frameHeaderBytes", 8);
        c.put("referenceBytes", ref);
        c.put("klassBytes", klass);
        c.put("markWordBytes", mark);
        c.put("objectHeaderBytes", objHeader);
        c.put("arrayHeaderBytes", arrHeader);
        long maxHeap = Runtime.getRuntime().maxMemory();
        try {
            if (flags.containsKey("MaxHeapSize")) {
                long v = Long.parseLong(flags.get("MaxHeapSize"));
                if (v > 0) maxHeap = v;
            }
        } catch (Exception ignored) {
        }
        c.put("_maxMemoryBytes", maxHeap);
        return c;
    }

    // ---------------------------------------------------------------- output model

    private static Map<String, Object> toStep(int index, Snapshot prev, Snapshot cur, boolean first) {
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("index", index);
        s.put("line", cur.line);
        s.put("cls", cur.cls);
        s.put("method", cur.method);

        List<Map<String, Object>> frames = new ArrayList<>();
        for (FrameInfo f : cur.frames) {
            List<Map<String, Object>> locals = new ArrayList<>();
            for (LocalVar l : f.locals()) {
                Map<String, Object> lm = new LinkedHashMap<>();
                lm.put("name", l.name());
                lm.put("value", l.val().toMap());
                locals.add(lm);
            }
            Map<String, Object> fm = new LinkedHashMap<>();
            fm.put("class", f.cls());
            fm.put("method", f.method());
            fm.put("line", f.line());
            fm.put("locals", locals);
            frames.add(fm);
        }
        s.put("frames", frames);

        List<Map<String, Object>> heap = new ArrayList<>();
        for (HeapObj o : cur.heap.values()) heap.add(o.toMap());
        s.put("heap", heap);
        if (cur.objectsOmitted) s.put("objectsOmitted", true);

        Map<String, Object> statics = new LinkedHashMap<>();
        for (Map.Entry<String, Val> e : cur.statics.entrySet()) {
            statics.put(e.getKey(), e.getValue().toMap());
        }
        s.put("statics", statics);
        s.put("events", diff(prev, cur, first));
        return s;
    }

    private static List<Map<String, Object>> diff(Snapshot prev, Snapshot cur, boolean first) {
        List<Map<String, Object>> evs = new ArrayList<>();
        if (first) {
            evs.add(ev("start", "进入 " + cur.method + " 方法", null));
            return evs;
        }

        if (cur.frames.size() > prev.frames.size()) {
            FrameInfo nf = cur.frames.get(0);
            Map<String, Object> extra = new LinkedHashMap<>();
            extra.put("frame", 0);
            String name = "<init>".equals(nf.method()) ? "构造方法 " + nf.cls() : nf.method();
            evs.add(ev("call", "调用 " + name + "(" + argsText(nf) + ")", extra));
        } else if (cur.frames.size() < prev.frames.size()) {
            evs.add(ev("return", "返回 " + cur.frames.get(0).method() + "()", null));
        } else {
            for (int i = 0; i < cur.frames.size(); i++) {
                FrameInfo cf = cur.frames.get(i);
                FrameInfo pf = prev.frames.get(i);
                if (!cf.method().equals(pf.method())) continue;
                Map<String, Val> pv = new HashMap<>();
                for (LocalVar l : pf.locals()) pv.put(l.name(), l.val());
                for (LocalVar l : cf.locals()) {
                    Val old = pv.get(l.name());
                    if (old == null) {
                        Map<String, Object> extra = new LinkedHashMap<>();
                        extra.put("frame", i);
                        extra.put("name", l.name());
                        extra.put("to", l.val().text());
                        evs.add(ev("local", "新变量 " + l.name() + " = " + l.val().text(), extra));
                    } else if (!sameVal(old, l.val())) {
                        Map<String, Object> extra = new LinkedHashMap<>();
                        extra.put("frame", i);
                        extra.put("name", l.name());
                        extra.put("from", old.text());
                        extra.put("to", l.val().text());
                        String where = i == 0 ? "" : "（" + cf.method() + " 帧）";
                        evs.add(ev("local", "变量 " + l.name() + where + ": " + old.text() + " → " + l.val().text(), extra));
                    }
                }
            }
        }

        for (Map.Entry<String, HeapObj> e : cur.heap.entrySet()) {
            String id = e.getKey();
            HeapObj o = e.getValue();
            HeapObj p = prev.heap.get(id);
            if (p == null) {
                if (prev.objectsOmitted) continue;
                Map<String, Object> extra = new LinkedHashMap<>();
                extra.put("id", id);
                evs.add(ev("new", "创建 " + o.type() + " #" + id, extra));
                continue;
            }
            if (o.fields() != null) {
                Map<String, Val> oldFields = new HashMap<>();
                if (p.fields() != null) for (LocalVar f : p.fields()) oldFields.put(f.name(), f.val());
                for (LocalVar f : o.fields()) {
                    Val old = oldFields.get(f.name());
                    if (old != null && !sameVal(old, f.val())) {
                        Map<String, Object> extra = new LinkedHashMap<>();
                        extra.put("id", id);
                        extra.put("field", f.name());
                        extra.put("from", old.text());
                        extra.put("to", f.val().text());
                        evs.add(ev("field", o.type() + " #" + id + "." + f.name() + ": "
                                + old.text() + " → " + f.val().text(), extra));
                    }
                }
            }
            if (o.elements() != null && p.elements() != null) {
                int n = Math.min(o.elements().size(), p.elements().size());
                for (int i = 0; i < n; i++) {
                    Val a = p.elements().get(i);
                    Val b = o.elements().get(i);
                    if (!sameVal(a, b)) {
                        Map<String, Object> extra = new LinkedHashMap<>();
                        extra.put("id", id);
                        extra.put("field", String.valueOf(i));
                        extra.put("from", a.text());
                        extra.put("to", b.text());
                        evs.add(ev("field", o.type() + " #" + id + "[" + i + "]: " + a.text() + " → " + b.text(), extra));
                    }
                }
            }
        }
        for (Map.Entry<String, HeapObj> e : prev.heap.entrySet()) {
            if (!cur.objectsOmitted && !cur.heap.containsKey(e.getKey())) {
                HeapObj o = e.getValue();
                Map<String, Object> extra = new LinkedHashMap<>();
                extra.put("id", e.getKey());
                evs.add(ev("gc", "对象 " + o.type() + " #" + e.getKey() + " 不再可达（可被回收）", extra));
            }
        }

        for (Map.Entry<String, Val> e : cur.statics.entrySet()) {
            Val old = prev.statics.get(e.getKey());
            if (old != null && !sameVal(old, e.getValue())) {
                Map<String, Object> extra = new LinkedHashMap<>();
                extra.put("name", e.getKey());
                extra.put("from", old.text());
                extra.put("to", e.getValue().text());
                evs.add(ev("static", e.getKey() + ": " + old.text() + " → " + e.getValue().text(), extra));
            }
        }

        if (evs.isEmpty()) {
            evs.add(ev("step", "到达第 " + cur.line + " 行（" + cur.method + "）", null));
        }
        return evs;
    }

    @SuppressWarnings("unchecked")
    private static void bridgeOperandStack(List<Map<String, Object>> steps) {
        for (int k = 1; k + 1 < steps.size(); k++) {
            Map<String, Object> prev = steps.get(k - 1);
            Map<String, Object> cur = steps.get(k);
            Map<String, Object> next = steps.get(k + 1);
            if (prev.containsKey("objectsOmitted") || cur.containsKey("objectsOmitted")
                    || next.containsKey("objectsOmitted")) continue;
            List<Map<String, Object>> curHeap = (List<Map<String, Object>>) cur.get("heap");
            List<Map<String, Object>> nextHeap = (List<Map<String, Object>>) next.get("heap");
            Set<String> prevIds = ids((List<Map<String, Object>>) prev.get("heap"));
            Set<String> curIds = ids(curHeap);
            List<String> bridged = new ArrayList<>();
            for (Map<String, Object> o : nextHeap) {
                String id = String.valueOf(o.get("id"));
                if (!curIds.contains(id) && prevIds.contains(id)) bridged.add(id);
            }
            if (bridged.isEmpty() || curHeap.size() + bridged.size() > Snapshotter.MAX_OBJECTS) continue;

            List<Map<String, Object>> merged = new ArrayList<>();
            for (Map<String, Object> o : nextHeap) {
                String id = String.valueOf(o.get("id"));
                Map<String, Object> existing = byId(curHeap, id);
                if (existing != null) merged.add(existing);
                else if (bridged.contains(id)) merged.add(o);
            }
            for (Map<String, Object> o : curHeap) {
                if (byId(merged, String.valueOf(o.get("id"))) == null) merged.add(o);
            }
            cur.put("heap", merged);

            Set<String> bridgedSet = new java.util.HashSet<>(bridged);
            removeEvents(cur, "gc", "id", bridgedSet);
            removeEvents(next, "new", "id", bridgedSet);
        }
    }

    private static Set<String> ids(List<Map<String, Object>> heap) {
        Set<String> out = new java.util.HashSet<>();
        for (Map<String, Object> o : heap) out.add(String.valueOf(o.get("id")));
        return out;
    }

    private static Map<String, Object> byId(List<Map<String, Object>> heap, String id) {
        for (Map<String, Object> o : heap) {
            if (id.equals(String.valueOf(o.get("id")))) return o;
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private static void removeEvents(Map<String, Object> step, String type, String key, Set<String> values) {
        List<Map<String, Object>> evs = (List<Map<String, Object>>) step.get("events");
        evs.removeIf(e -> type.equals(e.get("type")) && values.contains(String.valueOf(e.get(key))));
        if (evs.isEmpty()) {
            evs.add(ev("step", "到达第 " + step.get("line") + " 行（" + step.get("method") + "）", null));
        }
    }

    private static Map<String, Object> ev(String type, String text, Map<String, Object> extra) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", type);
        m.put("text", text);
        if (extra != null) m.putAll(extra);
        return m;
    }

    private static String argsText(FrameInfo f) {
        List<String> parts = new ArrayList<>();
        for (LocalVar l : f.locals()) {
            if (l.name().equals("this")) continue;
            parts.add(l.name() + " = " + l.val().text());
            if (parts.size() >= 4) break;
        }
        return String.join(", ", parts);
    }

    private static boolean sameVal(Val a, Val b) {
        if (a == null || b == null) return a == b;
        if (!a.kind().equals(b.kind())) return false;
        if ("ref".equals(a.kind())) return Objects.equals(a.id(), b.id());
        if ("primitive".equals(a.kind())) return Objects.equals(a.value(), b.value());
        return true;
    }

    // ---------------------------------------------------------------- plumbing

    private static boolean compile(Path srcFile, Path classesDir) throws IOException {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            System.err.println("需要 JDK（找不到 Java 编译器）");
            return false;
        }
        DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
        try (StandardJavaFileManager fm = compiler.getStandardFileManager(diags, null, StandardCharsets.UTF_8)) {
            Iterable<? extends JavaFileObject> units = fm.getJavaFileObjects(srcFile);
            List<String> options = List.of("-g", "-encoding", "UTF-8", "-d", classesDir.toString());
            boolean ok = Boolean.TRUE.equals(compiler.getTask(null, fm, diags, options, null, units).call());
            if (!ok) {
                for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
                    System.err.println(d.getKind() + " 第 " + d.getLineNumber() + " 行: " + d.getMessage(null));
                }
            }
            return ok;
        }
    }

    private static VirtualMachine attach(int port, Process proc) throws Exception {
        long deadline = System.currentTimeMillis() + 10_000;
        while (System.currentTimeMillis() < deadline) {
            try {
                AttachingConnector conn = null;
                for (AttachingConnector c : Bootstrap.virtualMachineManager().attachingConnectors()) {
                    if ("com.sun.jdi.SocketAttach".equals(c.name())) {
                        conn = c;
                        break;
                    }
                }
                if (conn == null) throw new IOException("no socket attaching connector");
                Map<String, Connector.Argument> cargs = conn.defaultArguments();
                if (cargs.containsKey("hostname")) cargs.get("hostname").setValue("127.0.0.1");
                cargs.get("port").setValue(String.valueOf(port));
                return conn.attach(cargs);
            } catch (IOException e) {
                if (!proc.isAlive()) return null;
                Thread.sleep(120);
            }
        }
        return null;
    }

    private static Map<String, String> parseArgs(String[] args) {
        Map<String, String> m = new HashMap<>();
        for (int i = 0; i < args.length; i++) {
            String a = args[i];
            if (a.startsWith("--")) {
                String key = a.substring(2);
                String val = (i + 1 < args.length) ? args[++i] : "true";
                m.put(key, val);
            }
        }
        return m;
    }

    private static String detectMainClass(String src) {
        String s = src.replaceAll("(?s)/\\*.*?\\*/", " ").replaceAll("(?m)//.*$", " ");
        Matcher m = Pattern.compile("public\\s+(?:final\\s+|abstract\\s+)?class\\s+([A-Za-z_$][\\w$]*)").matcher(s);
        if (m.find()) return m.group(1);
        m = Pattern.compile("class\\s+([A-Za-z_$][\\w$]*)").matcher(s);
        if (m.find()) return m.group(1);
        return "Main";
    }
}
