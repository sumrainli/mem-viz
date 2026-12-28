// Virtual addresses and byte layouts are a teaching model. Values, object identities,
// source locations and lifetimes come from the adapter, never from a demo script.
const Memory = (() => {
  const WINDOW = 192;
  const align = (n, a) => Math.ceil(n / a) * a;
  const address = n => '0x' + n.toString(16).toUpperCase().padStart(2, '0');
  const byte = n => n.toString(16).toUpperCase().padStart(2, '0');
  const pretty = v => !v ? '' : v.kind === 'ref' ? '#' + v.id : String(v.value ?? 'null');
  const types = {boolean:1, bool:1, byte:1, char:2, short:2, int:4, float:4, long:8, double:8};
  const length = (v, fallback) => Number.isInteger(v) && v > 0 && v <= 4096 ? v : fallback;
  const ref = v => v?.kind === 'ref' ? String(v.id) : null;

  function normalize(step, regions) {
    const byKind = {frames:[], objects:[], bindings:[]};
    for (const region of regions || []) {
      const data = step.regions?.[region.slot];
      if (data == null || !Array.isArray(byKind[region.kind])) continue;
      if (region.kind === 'bindings') byKind.bindings.push({slot:region.slot, data});
      else byKind[region.kind].push(...data);
    }
    const has = kind => regions?.some(r => r.kind === kind && step.regions?.[r.slot] != null);
    const bindings = has('bindings') ? byKind.bindings : [{slot:'static',data:step.statics || {}}];
    return {
      frames:has('frames') ? byKind.frames : step.frames || [],
      heap:has('objects') ? byKind.objects : step.heap || [],
      globals:bindings.flatMap(({slot,data}) => {
        const pairs = Array.isArray(data) ? data.map(x => [x.name,x.value]) : Object.entries(data);
        return pairs.map(([name,value]) => ({name,value,key:JSON.stringify([slot,name])}));
      })
    };
  }

  // A known value can be encoded. Headers, alignment and missing targets remain unknown.
  function encode(part, objects, meta) {
    const {value:v,size} = part;
    if (part.bytes) return part.bytes;
    if (!v || size > 8) return null;
    const le = meta.config?.endianness !== 'big';
    const data = new Uint8Array(size);
    const view = new DataView(data.buffer);
    const type = v.type, val = String(v.value);
    let number;
    if (v.kind === 'null') return data;
    if (v.kind === 'ref') {
      const target = objects.get(ref(v));
      if (!target) return null;
      // Reserve zero for null. The grid prints offsets relative to this base.
      number = 0x1000 + target.start;
    } else if (type === 'boolean' || type === 'bool') {
      number = /^(true|1)$/i.test(val) ? 1 : 0;
    } else if (type === 'char' && /^'.'$/u.test(val)) {
      number = val.codePointAt(1);
    } else if (type === 'float' || type === 'double' || (type === 'int' && meta.language === 'javascript')) {
      if (size === 4) view.setFloat32(0, Number(val), le);
      else if (size === 8) view.setFloat64(0, Number(val), le);
      else return null;
      return data;
    } else if (/^-?\d+n?$/.test(val)) {
      number = val.replace(/n$/, '');
    } else return null;
    let bits = BigInt(number);
    if (bits < -(1n << BigInt(size*8-1)) || bits >= (1n << BigInt(size*8))) return null;
    for (let i=0; i<size; i++, bits >>= 8n) data[le ? i : size-i-1] = Number(bits & 255n);
    return data;
  }

  function create(trace) {
    if (!trace?.meta || !Array.isArray(trace.steps) || !trace.steps.length) throw Error('没有可回放的执行步骤');
    const {meta,steps} = trace, c = meta.config || {};
    if (meta.source != null && typeof meta.source !== 'string') throw Error('追踪源码格式无效');
    if (steps.some(s => !s || typeof s !== 'object' || Array.isArray(s) ||
        (s.events != null && (!Array.isArray(s.events) || s.events.some(e => !e || typeof e !== 'object'))))) {
      throw Error('追踪步骤格式无效');
    }
    const refSize = length(c.referenceBytes,8), alignment = length(c.objectAlignment,8);
    const width = v => v?.kind === 'primitive' ?
      length(c.typeBytes?.[v.type],length(types[v.type],refSize)) : refSize;
    const header = length(c.frameHeaderBytes,8);
    const normalized = steps.map(s => normalize(s,meta.regions));
    const globals = new Map();
    // Reserve stable offsets across all steps, even when a binding is temporarily absent.
    for (const {globals:vars} of normalized) for (const {key,value} of vars) {
      globals.set(key,Math.max(globals.get(key) || 0,width(value)));
    }
    let dataEnd = 0;
    for (const [key,size] of globals) {
      globals.set(key,dataEnd);
      dataEnd += size;
    }
    const heapStart = align(dataEnd,16);
    let high = heapStart, stackPeak = 0;
    const live = new Map();
    function makeObject(o) {
      const id = String(o.id), array = o.kind === 'array' || o.kind === 'set';
      const name = o.type + ' #' + id;
      const parts = [], headSize = array ? length(c.arrayHeaderBytes,16) : length(c.objectHeaderBytes,16);
      let size=0;
      function append(label,bytes,value,extra={}) {
        parts.push({label,offset:size,size:bytes,value,...extra});
        size += bytes;
      }
      append(name+' · '+(array?'数组头':'对象头'),headSize,null,{head:true});
      if (o.kind === 'string') {
        const bytes = new TextEncoder().encode(String(o.display || '').replace(/^"|"$/g,''));
        if (bytes.length) append(String(o.display),bytes.length,null,{bytes});
      }
      for (const [i,v] of (o.elements || []).entries()) append('['+i+']',width(v),v,{index:i});
      for (const f of o.fields || []) append(f.name,width(f.value),f.value);
      const padding = align(size,alignment)-size;
      if (padding) append('对齐填充',padding,null,{pad:true});
      return {id,name,key:'obj:'+id,kind:'heap',parts,size};
    }
    // Address order, not snapshot order, determines the first available aligned hole.
    function place(objects) {
      const current = new Map(objects.map(a => [a.id,a]));
      for (const [id,old] of live) {
        const next = current.get(id);
        if (!next || next.size !== old.size) live.delete(id);
      }
      const sorted = [...live.values()].sort((a,b)=>a.start-b.start);
      const holes=[];
      let cursor=heapStart;
      for (const block of sorted) {
        if (cursor < block.start) holes.push({start:cursor,end:block.start});
        cursor=block.start+block.size;
      }
      for (const block of objects) {
        const prior=live.get(block.id);
        if (prior) block.start=prior.start;
        else {
          const hole=holes.find(h=>h.end-h.start>=block.size);
          block.start=hole ? hole.start : cursor;
          if (hole) hole.start+=block.size;
          else cursor+=block.size;
          block.reused=block.start<high;
        }
        live.set(block.id,block);
      }
      high=Math.max(high,cursor);
    }

    const snapshots = normalized.map(({frames,heap,globals:vars}) => {
      const blocks=heap.map(makeObject);
      place(blocks);
      for (const {key,name,value} of vars) {
        const size=width(value);
        blocks.push({kind:'data',name,key:'global:'+key,start:globals.get(key),size,
          parts:[{offset:0,label:name,value,size}]});
      }
      // Keep the caller at the high end. Adding a local extends only the low end.
      let top=0;
      for (let i=frames.length-1;i>=0;i--) {
        const f=frames[i], name=f.method==='<'+'module>'?'模块':f.method+'()';
        const before=top, parts=[];
        top-=header;
        parts.push({label:name+' · 帧头',size:header,offset:top,head:true});
        for (const l of f.locals || []) {
          const size=width(l.value);
          top-=size;
          parts.push({label:l.name,size,value:l.value,offset:top});
        }
        const size=align(before-top, Math.min(8,alignment));
        const pad=size-(before-top);
        top-=pad;
        if (pad) parts.push({label:'对齐填充',size:pad,offset:top,pad:true});
        for (const p of parts) p.offset-=top;
        blocks.push({kind:'stack',key:JSON.stringify([frames.length-i,f.class,f.method]),name,
          start:top,parts,size,line:f.line});
      }
      stackPeak=Math.max(stackPeak,-top);
      return blocks;
    });
    // Three rows between the heap and stack peaks: one of heap headroom, one of
    // stack headroom, and one that stays unmapped so the two never touch.
    const capacity=Math.max(WINDOW,align(high+stackPeak+48,16));
    // A fixed capacity for the whole recording keeps arbitrary seeks deterministic.
    let previous=new Map();
    const states=snapshots.map((blocks,index)=>{
      const objects=new Map(), counts={stack:0,heap:0,data:0};
      for (const b of blocks) {
        if (b.kind==='stack') b.start+=capacity;
        if (b.kind==='heap') objects.set(b.id,b);
        counts[b.kind]+=b.size;
      }
      const parts=[], lookup=new Map(), refs=new Map();
      for (const b of blocks) {
        b.parts.forEach((p,i)=>{
          p.key=JSON.stringify([b.key,p.label,i]);
          p.block=b;
          p.start=b.start+p.offset;
          p.end=p.start+p.size;
          p.target=ref(p.value);
          if (p.target!==null) {
            if (!refs.has(p.target)) refs.set(p.target,[]);
            refs.get(p.target).push(p);
          }
          p.bytes=encode(p,objects,meta);
          const old=previous.get(p.key);
          p.previous=old?.bytes;
          p.hot=!old || old.start!==p.start || old.size!==p.size ||
            pretty(old.value)!==pretty(p.value) || old.value?.type!==p.value?.type ||
            (p.target!==null && p.bytes?.some((v,k)=>v!==old.bytes?.[k]));
          lookup.set(p.key,p);
          parts.push(p);
        });
      }
      previous=lookup;
      const focus=parts.find(p=>p.hot && p.value && !p.target) || parts.find(p=>p.hot && !p.pad) ||
        parts.find(p=>p.block.kind==='stack') || parts[0];
      parts.sort((a,b)=>a.start-b.start);
      const used=counts.stack+counts.heap+counts.data;
      return {parts,objects,refs,lookup,counts,used,focus,step:steps[index]};
    });
    return {states,meta,capacity};
  }

  return {create,WINDOW,address,byte,pretty};
})();
if (typeof module !== 'undefined') module.exports = Memory;
