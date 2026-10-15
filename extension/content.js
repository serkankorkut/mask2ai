(() => {
  const { mask, unmask, configure } = window.pii;
  window.addEventListener('message', e => { if (e.source === window && e.data && e.data.type === 'mask2ai-config') configure(e.data.config); });
  const { isChatRequest, isRpcRequest, rewrite, rewriteRpc } = window.piiRewrite;
  const { maskFile, maskFormData } = window.mask2aiFiles;
  const KEY = 'mask2ai-map';
  const map = (() => {
    try { return JSON.parse(sessionStorage.getItem(KEY)) || {}; } catch { return {}; }
  })();
  const save = found => {
    Object.assign(map, found);
    try { sessionStorage.setItem(KEY, JSON.stringify(map)); } catch {}
  };

  const style = 'position:fixed;z-index:2147483647;font:13px/1.4 system-ui,sans-serif;color:#fff;background:#6b21a8;border-radius:8px;padding:6px 10px;box-shadow:0 2px 8px rgba(0,0,0,.3);pointer-events:none;';
  const show = (text, ms) => {
    const el = document.createElement('div');
    el.setAttribute('data-mask2ai', '');
    el.style.cssText = style + 'right:16px;bottom:16px;';
    el.textContent = '🛡 mask2ai: ' + text;
    (document.body || document.documentElement).appendChild(el);
    if (ms) setTimeout(() => el.remove(), ms);
  };
  document.addEventListener('DOMContentLoaded', () => show('on, personal data is masked before sending', 4000));

  const gunzip = bytes => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  const gzip = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

  const origFetch = window.fetch;
  const bodyBytes = async body => typeof body === 'string' ? new TextEncoder().encode(body)
    : body instanceof ArrayBuffer ? new Uint8Array(body)
    : ArrayBuffer.isView(body) ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : body instanceof Blob ? new Uint8Array(await body.arrayBuffer())
    : body == null ? new Uint8Array(0)
    : null;
  window.fetch = async function (input, init) {
    let chat = false;
    try {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const warn = name => show(`${name} was uploaded uninspected, PDFs and images are not masked in the browser`, 6000);
      if (isRpcRequest(url) && method !== 'GET' && method !== 'HEAD') {
        chat = true;
        const found = {};
        const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
        const fromRequest = input instanceof Request && !(init && 'body' in init);
        const bytes = fromRequest ? new Uint8Array(await input.clone().arrayBuffer()) : await bodyBytes(init && init.body);
        if (!bytes) throw new Error('unsupported request body');
        const body = await rewriteRpc(bytes, headers.get('content-type'), mask, found);
        if (body !== bytes) {
          if (fromRequest) input = new Request(input, { body });
          else init = Object.assign({}, init, { body });
        }
        const n = Object.keys(found).length;
        if (n) {
          save(found);
          show(`masked ${n} value${n === 1 ? '' : 's'} before sending`, 4000);
        }
      } else if (init && init.body instanceof FormData) {
        const found = {};
        init = Object.assign({}, init, { body: await maskFormData(init.body, mask, found, warn) });
        const n = Object.keys(found).length;
        if (n) {
          save(found);
          show(`masked ${n} value${n === 1 ? '' : 's'} in an uploaded file`, 5000);
        }
      } else if (init && init.body instanceof File) {
        const found = {};
        const masked = await maskFile(init.body, mask, found);
        if (masked !== init.body) init = Object.assign({}, init, { body: masked });
        const n = Object.keys(found).length;
        if (n) {
          save(found);
          show(`masked ${n} value${n === 1 ? '' : 's'} in ${init.body.name}`, 5000);
        } else if (window.mask2aiFiles.classify(init.body.name) === 'opaque') warn(init.body.name);
      } else if (isChatRequest(url)) {
        chat = true;
        const found = {};
        if (init && typeof init.body === 'string') {
          const body = rewrite(init.body, mask, found);
          if (Object.keys(found).length) init = Object.assign({}, init, { body });
        } else if (init && (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body))) {
          const bytes = init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
          const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
          const body = rewrite(gz ? await gunzip(bytes) : new TextDecoder().decode(bytes), mask, found);
          if (Object.keys(found).length) init = Object.assign({}, init, { body: gz ? await gzip(body) : new TextEncoder().encode(body) });
        } else if (init && init.body instanceof URLSearchParams) {
          const body = rewrite(init.body.toString(), mask, found);
          if (Object.keys(found).length) init = Object.assign({}, init, { body: new URLSearchParams(body) });
        } else if (input instanceof Request && !(init && init.body) && input.method === 'POST') {
          const body = rewrite(await input.clone().text(), mask, found);
          if (Object.keys(found).length) input = new Request(input, { body });
        }
        const n = Object.keys(found).length;
        if (n) {
          save(found);
          show(`masked ${n} value${n === 1 ? '' : 's'} before sending`, 4000);
        }
      }
    } catch (e) {
      if (chat) {
        show('blocked a message it could not inspect, nothing was sent', 8000);
        throw new TypeError('mask2ai blocked an uninspectable chat request: ' + (e && e.message));
      }
    }
    return origFetch.call(this, input, init);
  };

  const BARE = /(?<![A-Za-z0-9_])PII_[A-Z]+_[0-9a-f]{6}(?![A-Za-z0-9_])/g;
  const restore = text => unmask(text, map).replace(BARE, p => map[`__${p}__`] ?? p);
  const fix = node => {
    if (node.nodeType !== 3 || !node.data.includes('PII_') || node.parentElement?.closest('[contenteditable], textarea, [data-mask2ai]')) return;
    const text = restore(node.data);
    if (text !== node.data) node.data = text;
  };
  const fixField = el => {
    if (el === document.activeElement || !el.value.includes('PII_') || el.closest('[contenteditable], [data-mask2ai]')) return;
    const value = restore(el.value);
    if (value === el.value) return;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  setInterval(() => document.querySelectorAll('textarea, input:not([type]), input[type=text]').forEach(fixField), 500);
  const scan = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) fix(n);
  };
  new MutationObserver(muts => {
    for (const m of muts) {
      if (m.type === 'characterData') fix(m.target);
      for (const n of m.addedNodes) n.nodeType === 3 ? fix(n) : n.nodeType === 1 && scan(n);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
})();