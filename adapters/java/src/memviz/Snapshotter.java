package memviz;

import com.sun.jdi.AbsentInformationException;
import com.sun.jdi.ArrayReference;
import com.sun.jdi.BooleanValue;
import com.sun.jdi.ByteValue;
import com.sun.jdi.CharValue;
import com.sun.jdi.DoubleValue;
import com.sun.jdi.Field;
import com.sun.jdi.FloatValue;
import com.sun.jdi.IncompatibleThreadStateException;
import com.sun.jdi.IntegerValue;
import com.sun.jdi.LocalVariable;
import com.sun.jdi.Location;
import com.sun.jdi.LongValue;
import com.sun.jdi.ObjectCollectedException;
import com.sun.jdi.ObjectReference;
import com.sun.jdi.PrimitiveValue;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.ShortValue;
import com.sun.jdi.StackFrame;
import com.sun.jdi.StringReference;
import com.sun.jdi.ThreadReference;
import com.sun.jdi.Value;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Captures one memory snapshot at a JDI suspend point:
 * stack frames (locals + this), the heap graph reachable from them, and static fields.
 */
public class Snapshotter {

    static final int MAX_OBJECTS = 200;
    private static final int MAX_ARRAY = 100;
    private static final int MAX_FIELDS = 40;

    private final boolean verbose;
    private final Set<String> pendingClasses = new LinkedHashSet<>();
    private final Set<ReferenceType> userTypes = new LinkedHashSet<>();

    public Snapshotter(boolean verbose) {
        this.verbose = verbose;
    }

    public Snapshotter(boolean verbose, Path classesDir) throws IOException {
        this(verbose);
        // Only consider classes emitted by this single-file compilation.
        try (var files = Files.list(classesDir)) {
            files.map(p -> p.getFileName().toString()).filter(n -> n.endsWith(".class"))
                    .map(n -> n.substring(0, n.length() - 6)).sorted().forEach(pendingClasses::add);
        }
    }

    private void discoverTypes(ReferenceType mainRt) {
        if (mainRt == null) return;
        userTypes.add(mainRt);
        pendingClasses.remove(mainRt.name());
        // classesByName observes prepared classes without loading them. This
        // also finds a class used only by getstatic/putstatic (never on stack).
        pendingClasses.removeIf(name -> {
            for (ReferenceType rt : mainRt.virtualMachine().classesByName(name)) {
                if (rt.isPrepared() && Objects.equals(rt.classLoader(), mainRt.classLoader())) {
                    userTypes.add(rt);
                    return true;
                }
            }
            return false;
        });
    }

    private void skipped(int step, String location, Exception error) {
        if (verbose) System.err.printf("[trace] step=%d skipped %s: %s%n", step, location, error);
    }

    // Reserve each id before emitting a ref. The budget includes queued objects
    // as well as expanded ones, so every published ref has a target this step.
    private static final class ObjectQueue {
        final Set<Long> admitted = new HashSet<>();
        final Deque<ObjectReference> pending = new ArrayDeque<>();
        boolean omitted;

        Val value(Value value) {
            if (value instanceof ObjectReference o && !admitted.contains(o.uniqueID())) {
                if (admitted.size() >= MAX_OBJECTS) {
                    omitted = true;
                    return Val.primitive("omitted", "…");
                }
                admitted.add(o.uniqueID());
                pending.add(o);
            }
            return toVal(value);
        }
    }

    public Snapshot capture(ThreadReference thread, ReferenceType mainRt, int step) throws IncompatibleThreadStateException {
        Snapshot snap = new Snapshot();
        List<StackFrame> frames = thread.frames();
        ObjectQueue objects = new ObjectQueue();
        discoverTypes(mainRt);

        for (int i = 0; i < frames.size(); i++) {
            StackFrame frame = frames.get(i);
            Location loc = frame.location();
            ReferenceType declaring = loc.declaringType();
            if (i == 0) {
                snap.line = loc.lineNumber();
                snap.cls = simple(declaring.name());
                snap.method = loc.method().name();
            }
            if (!isJdk(declaring.name()) && mainRt != null
                    && Objects.equals(declaring.classLoader(), mainRt.classLoader())) userTypes.add(declaring);

            List<LocalVar> locals = new ArrayList<>();
            try {
                List<LocalVariable> vars = frame.visibleVariables();
                Map<LocalVariable, Value> values = frame.getValues(vars);
                for (LocalVariable v : vars) {
                    Value val = values.get(v);
                    locals.add(new LocalVar(v.name(), objects.value(val)));
                }
            } catch (AbsentInformationException e) {
                skipped(step, loc + " locals", e);
            }
            try {
                ObjectReference th = frame.thisObject();
                if (th != null) {
                    locals.add(0, new LocalVar("this", objects.value(th)));
                }
            } catch (Exception e) {
                skipped(step, loc + " this", e);
            }
            snap.frames.add(new FrameInfo(simple(declaring.name()), loc.method().name(), loc.lineNumber(), locals));
        }

        // Keep class identity across returns, but always re-read field values.
        for (ReferenceType rt : userTypes) {
            for (Field f : rt.fields()) {
                if (!f.isStatic() || f.isSynthetic()) continue;
                try {
                    Value v = rt.getValue(f);
                    snap.statics.put(simple(rt.name()) + "." + f.name(), objects.value(v));
                } catch (Exception e) {
                    skipped(step, rt.name() + "." + f.name(), e);
                }
            }
        }

        LinkedHashMap<String, HeapObj> heap = new LinkedHashMap<>();
        while (!objects.pending.isEmpty()) {
            ObjectReference o = objects.pending.remove();
            String id = String.valueOf(o.uniqueID());
            ReferenceType rt = o.referenceType();
            String typeName = simple(rt.name());

            if (o instanceof StringReference sr) {
                String text;
                try {
                    text = sr.value();
                } catch (ObjectCollectedException e) {
                    text = "?";
                }
                heap.put(id, HeapObj.string(id, "\"" + text + "\""));
                continue;
            }

            if (o instanceof ArrayReference ar) {
                int total = ar.length();
                int n = Math.min(total, MAX_ARRAY);
                List<Value> vals = ar.getValues(0, n);
                List<Val> els = new ArrayList<>(n);
                for (int i = 0; i < n; i++) {
                    Value ev = vals.get(i);
                    els.add(objects.value(ev));
                }
                heap.put(id, HeapObj.array(id, typeName, els, total));
                continue;
            }

            List<LocalVar> fields = new ArrayList<>();
            if (!isJdk(rt.name())) {
                for (Field f : rt.allFields()) {
                    if (f.isStatic() || f.isSynthetic()) continue;
                    if (fields.size() >= MAX_FIELDS) break;
                    try {
                        Value fv = o.getValue(f);
                        fields.add(new LocalVar(f.name(), objects.value(fv)));
                    } catch (Exception e) {
                        skipped(step, typeName + "#" + id + "." + f.name(), e);
                    }
                }
            }
            heap.put(id, HeapObj.object(id, typeName, fields));
        }
        snap.heap = heap;
        snap.objectsOmitted = objects.omitted;
        return snap;
    }

    private static Val toVal(Value v) {
        if (v == null) return Val.NULL;
        if (v instanceof PrimitiveValue pv) {
            String type = pv.type().name();
            String value;
            if (pv instanceof BooleanValue x) value = String.valueOf(x.value());
            else if (pv instanceof ByteValue x) value = String.valueOf(x.value());
            else if (pv instanceof ShortValue x) value = String.valueOf(x.value());
            else if (pv instanceof IntegerValue x) value = String.valueOf(x.value());
            else if (pv instanceof LongValue x) value = String.valueOf(x.value());
            else if (pv instanceof FloatValue x) value = String.valueOf(x.value());
            else if (pv instanceof DoubleValue x) value = String.valueOf(x.value());
            else if (pv instanceof CharValue x) value = "'" + x.value() + "'";
            else value = pv.toString();
            return Val.primitive(type, value);
        }
        if (v instanceof StringReference sr) {
            String text;
            try {
                text = sr.value();
            } catch (ObjectCollectedException e) {
                text = "?";
            }
            return Val.reference("String", String.valueOf(sr.uniqueID()), "\"" + text + "\"");
        }
        if (v instanceof ObjectReference o) {
            return Val.reference(simple(o.referenceType().name()), String.valueOf(o.uniqueID()), null);
        }
        return Val.NULL;
    }

    private static String simple(String name) {
        int arr = name.indexOf('[');
        if (arr >= 0) return simple(name.substring(0, arr)) + name.substring(arr);
        int dot = name.lastIndexOf('.');
        return dot >= 0 ? name.substring(dot + 1) : name;
    }

    private static boolean isJdk(String name) {
        return name.startsWith("java.") || name.startsWith("javax.") || name.startsWith("jdk.")
                || name.startsWith("sun.") || name.startsWith("com.sun.");
    }
}
