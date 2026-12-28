package memviz;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;

public class Snapshot {
    public int line;
    public String cls;
    public String method;
    public List<FrameInfo> frames = new ArrayList<>();
    public boolean objectsOmitted;
    public LinkedHashMap<String, HeapObj> heap = new LinkedHashMap<>();
    public LinkedHashMap<String, Val> statics = new LinkedHashMap<>();
}
