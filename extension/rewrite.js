(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.piiRewrite = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const TEXT_KEYS = new Set(['prompt', 'parts', 'extracted_content', 'text', 'content']);
  const isChatRequest = url => /\/(completion|conversation|chat_conversations)(\/[a-z_]+)?(\?|$)/.test(url.split('#')[0]);
  const isRpcRequest = url => /^(https?:\/\/[^/]+)?\/claudeai-rpc\//.test(url.split('#')[0]);
  const walk = (v, key, mask, found, all) => typeof v === 'string' ? (all || TEXT_KEYS.has(key) ? mask(v, found) : v)
    : Array.isArray(v) ? v.map(x => walk(x, key, mask, found, all))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k, mask, found, all)]))
    : v;
  const rewriteJson = (text, mask, found) => JSON.stringify(walk(JSON.parse(text), '', mask, found));
  const rewriteForm = (text, mask, found) => {
    const params = new URLSearchParams(text);
    for (const [k, v] of [...params.entries()]) {
      if (TEXT_KEYS.has(k)) params.set(k, mask(v, found));
      else if (/^[[{]/.test(v)) {
        try { params.set(k, rewriteJson(v, mask, found)); } catch {}
      }
    }
    return params.toString();
  };
  const rewrite = (bodyText, mask, found) => /^\s*[[{]/.test(bodyText) ? rewriteJson(bodyText, mask, found) : rewriteForm(bodyText, mask, found);

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const loose = new TextDecoder();
  const enc = new TextEncoder();
  const readVarint = (b, i) => {
    let v = 0;
    for (let s = 1, n = 0; n < 10 && i < b.length; s *= 128, n++) {
      const x = b[i++];
      v += (x & 0x7f) * s;
      if (x < 0x80) return [v, i];
    }
    throw new Error('bad varint');
  };
  const varint = v => {
    const out = [];
    while (v > 0x7f) {
      out.push((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return out;
  };
  const parse = b => {
    const fields = [];
    let i = 0;
    try {
      while (i < b.length) {
        const start = i;
        const [tag, j] = readVarint(b, i);
        const type = tag % 8;
        if (tag < 8 || tag >= 2 ** 32) return null;
        i = j;
        if (type === 0) i = readVarint(b, i)[1];
        else if (type === 1) i += 8;
        else if (type === 5) i += 4;
        else if (type === 2) {
          const [len, k] = readVarint(b, i);
          if (k + len > b.length) return null;
          fields.push({ head: b.subarray(start, j), data: b.subarray(k, k + len) });
          i = k + len;
          continue;
        } else return null;
        if (i > b.length) return null;
        fields.push({ raw: b.subarray(start, i) });
      }
    } catch {
      return null;
    }
    return fields;
  };
  const concat = parts => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };
  const maskMessage = (b, mask, found, depth) => {
    const fields = parse(b);
    if (!fields) return null;
    let changed = false;
    const parts = [];
    for (const f of fields) {
      if (f.raw) {
        parts.push(f.raw);
        continue;
      }
      const data = maskValue(f.data, mask, found, depth + 1);
      if (data !== f.data) changed = true;
      parts.push(f.head, Uint8Array.from(varint(data.length)), data);
    }
    return changed ? concat(parts) : b;
  };
  const clean = (text, mask) => {
    const probe = {};
    mask(text, probe);
    return !Object.keys(probe).length;
  };
  const maskValue = (data, mask, found, depth) => {
    let text = null;
    try { text = utf8.decode(data); } catch {}
    if (text !== null && UUID.test(text)) return data;
    const sub = data.length && depth < 64 ? maskMessage(data, mask, found, depth) : null;
    if (sub && (text === null || clean(loose.decode(sub), mask))) return sub;
    if (text === null) return data;
    const masked = mask(text, found);
    return masked === text ? data : enc.encode(masked);
  };
  const maskProto = (bytes, mask, found) => {
    const out = maskMessage(bytes, mask, found, 0);
    if (!out) throw new Error('unparseable protobuf body');
    return out;
  };
  const maskJsonBytes = (bytes, mask, found) => enc.encode(JSON.stringify(walk(JSON.parse(utf8.decode(bytes)), '', mask, found, true)));
  const pipe = (bytes, stream) => new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer().then(b => new Uint8Array(b));
  const gunzip = bytes => pipe(bytes, new DecompressionStream('gzip'));
  const gzip = bytes => pipe(bytes, new CompressionStream('gzip'));
  const isGzip = b => b.length > 1 && b[0] === 0x1f && b[1] === 0x8b;
  const rewriteRpc = async (bytes, contentType, mask, found) => {
    const type = (contentType || '').split(';')[0].trim().toLowerCase();
    const codec = /proto$/.test(type) ? maskProto : /json$/.test(type) ? maskJsonBytes : null;
    if (!codec) throw new Error(`unknown rpc content type ${type || '(none)'}`);
    if (!/^application\/connect\+/.test(type)) {
      if (!isGzip(bytes)) return codec(bytes, mask, found);
      const plain = await gunzip(bytes);
      const out = codec(plain, mask, found);
      return out === plain ? bytes : gzip(out);
    }
    const parts = [];
    let changed = false;
    for (let i = 0; i < bytes.length;) {
      if (i + 5 > bytes.length) throw new Error('truncated envelope');
      const flags = bytes[i];
      const len = ((bytes[i + 1] << 24) >>> 0) + (bytes[i + 2] << 16) + (bytes[i + 3] << 8) + bytes[i + 4];
      const data = bytes.subarray(i + 5, i + 5 + len);
      if (data.length !== len || flags & ~3) throw new Error('bad envelope');
      i += 5 + len;
      const plain = flags & 1 ? await gunzip(data) : data;
      const masked = codec(plain, mask, found);
      const out = masked === plain ? data : flags & 1 ? await gzip(masked) : masked;
      if (out !== data) changed = true;
      parts.push(Uint8Array.of(flags, out.length >>> 24, (out.length >> 16) & 255, (out.length >> 8) & 255, out.length & 255), out);
    }
    return changed ? concat(parts) : bytes;
  };
  return { isChatRequest, isRpcRequest, rewrite, rewriteRpc, parseProto: parse };
});