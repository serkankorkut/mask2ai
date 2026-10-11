#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const { mask, unmask, hasPlaceholder, deepMap, configure } = require('../core/pii.js');

const dir = process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), '.claude', 'mask2ai');
const file = id => path.join(dir, `${id}.jsonl`);
const save = (id, found) => {
  const lines = Object.entries(found).map(([p, v]) => JSON.stringify({ p, v }) + '\n').join('');
  if (!lines) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(file(id), lines, { mode: 0o600 });
};
const prune = () => {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl') && fs.statSync(path.join(dir, f)).mtimeMs < cutoff) fs.rmSync(path.join(dir, f), { force: true });
  } catch {}
};
const load = id => {
  const map = {};
  try {
    for (const line of fs.readFileSync(file(id), 'utf8').split('\n')) {
      if (!line) continue;
      const { p, v } = JSON.parse(line);
      map[p] = v;
    }
  } catch {}
  return map;
};

const onPath = name => (process.env.PATH || '').split(path.delimiter).some(d => d && (fs.existsSync(path.join(d, name)) || (process.platform === 'win32' && fs.existsSync(path.join(d, name + '.exe')))));
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const visionBinary = (compile = true) => {
  if (process.platform !== 'darwin') return null;
  const src = path.join(__dirname, 'vision.swift');
  const bin = path.join(dir, 'vision');
  try {
    if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(src).mtimeMs) return bin;
    if (!compile || spawnSync('xcode-select', ['-p'], { stdio: 'ignore' }).status !== 0) return null;
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${bin}.${process.pid}`;
    execFileSync('swiftc', ['-O', '-o', tmp, src], { stdio: 'ignore' });
    fs.renameSync(tmp, bin);
    return bin;
  } catch {
    return null;
  }
};
const vision = (...args) => run(visionBinary(), args);

const pdfEngine = (compile = true) => visionBinary(compile)
  ? { name: 'PDFKit', pages: f => vision('pdf-text', f).split('\n\f\n') }
  : onPath('pdftotext')
    ? { name: 'pdftotext', pages: f => run('pdftotext', ['-layout', '-enc', 'UTF-8', f, '-']).split('\f') }
    : null;

const tesseractLines = f => {
  const probe = spawnSync('tesseract', ['--list-langs'], { encoding: 'utf8' });
  const langs = ['eng', 'tur'].filter(l => new RegExp(`^${l}$`, 'm').test((probe.stdout || '') + (probe.stderr || '')));
  const lines = new Map();
  for (const row of run('tesseract', [f, '-', '-l', langs.length ? langs.join('+') : 'eng', 'tsv']).split('\n')) {
    const c = row.split('\t');
    if (c.length < 12 || c[0] !== '5' || !c[11].trim()) continue;
    const key = c.slice(1, 5).join(':');
    const box = [+c[6], +c[7], +c[8], +c[9]];
    const line = lines.get(key) || { text: '', words: [], box: box.slice() };
    if (line.text) line.text += ' ';
    line.words.push({ start: line.text.length, length: c[11].length, box });
    line.text += c[11];
    const b = line.box;
    const right = Math.max(b[0] + b[2], box[0] + box[2]);
    const bottom = Math.max(b[1] + b[3], box[1] + box[3]);
    b[0] = Math.min(b[0], box[0]);
    b[1] = Math.min(b[1], box[1]);
    b[2] = right - b[0];
    b[3] = bottom - b[1];
    lines.set(key, line);
  }
  return [...lines.values()];
};
const imageEngine = (compile = true) => {
  if (visionBinary(compile)) return { name: 'Vision', lines: f => JSON.parse(vision('ocr', f)), redact: (f, out, boxes) => vision('redact', f, out, JSON.stringify(boxes)) };
  const im = onPath('magick') ? 'magick' : process.platform !== 'win32' && onPath('convert') ? 'convert' : null;
  if (!im || !onPath('tesseract')) return null;
  const pad = 2;
  return { name: 'tesseract', lines: tesseractLines, redact: (f, out, boxes) => run(im, [f, '-fill', 'black', '-draw', boxes.map(b => `rectangle ${b[0] - pad},${b[1] - pad} ${b[0] + b[2] + pad},${b[1] + b[3] + pad}`).join(' '), out]) };
};

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i;
const readsDir = id => path.join(dir, 'reads', id);
const stem = f => `${path.basename(f)}-${crypto.createHash('sha1').update(f).digest('hex').slice(0, 8)}`;
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
const deny = (f, why) => ({
  systemMessage: `mask2ai: ${path.basename(f)} was not read, ${why}`,
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `mask2ai blocked this read because the file could not be inspected for personal data: ${why}.` }
});
const redirect = (input, out, systemMessage) => {
  const { pages, ...rest } = input.tool_input;
  return { systemMessage, hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...rest, file_path: out } } };
};

const pageRange = (spec, total) => {
  const picked = new Set();
  for (const part of String(spec).split(',')) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) return null;
    const from = +m[1];
    const to = m[2] ? +m[2] : from;
    if (from < 1 || to < from || from > total) return null;
    for (let i = from; i <= Math.min(to, total); i++) picked.add(i - 1);
  }
  return [...picked].sort((a, b) => a - b);
};

const redirectPdf = (id, input, found) => {
  const f = input.tool_input.file_path;
  const engine = pdfEngine();
  if (!engine) return deny(f, 'converting a PDF to text needs macOS with the Swift toolchain (xcode-select --install) or pdftotext from poppler on PATH');
  const pages = engine.pages(f).map(p => p.replace(/\s+$/, ''));
  while (pages.length > 1 && !pages[pages.length - 1]) pages.pop();
  const total = pages.length;
  const wanted = input.tool_input.pages ? pageRange(input.tool_input.pages, total) : null;
  if (input.tool_input.pages && !wanted) return deny(f, `pages ${input.tool_input.pages} is outside this ${count(total, 'page')} PDF`);
  const chosen = (wanted || pages.map((_, i) => i)).map(i => [i, pages[i]]);
  if (!chosen.some(([, p]) => p.trim())) return deny(f, 'it has no extractable text (a scanned PDF), ask for the pages as images instead');
  const text = chosen.map(([i, p]) => total > 1 ? `[page ${i + 1} of ${total}]\n${p}` : p).join('\n\n');
  const content = mask(text, found);
  const out = path.join(readsDir(id), `${stem(f)}.txt`);
  fs.mkdirSync(readsDir(id), { recursive: true });
  fs.writeFileSync(out, content, { mode: 0o600 });
  return redirect(input, out, `mask2ai: converted ${path.basename(f)} to text with ${engine.name} (${count(chosen.length, 'page')}) and masked ${count(Object.keys(found).length, 'value')}`);
};

const imageBoxes = (engine, f, found) => {
  const boxes = [];
  for (const line of engine.lines(f)) {
    const hits = {};
    mask(line.text, hits);
    for (const value of Object.values(hits)) {
      let at = line.text.indexOf(value);
      while (at >= 0) {
        const end = at + value.length;
        const words = line.words.filter(w => w.start < end && w.start + w.length > at);
        boxes.push(...(words.length ? words.map(w => w.box) : [line.box]));
        at = line.text.indexOf(value, end);
      }
    }
    Object.assign(found, hits);
  }
  return boxes;
};

const redirectImage = (id, input, found) => {
  const f = input.tool_input.file_path;
  const engine = imageEngine();
  if (!engine) return deny(f, 'redacting an image needs macOS with the Swift toolchain (xcode-select --install), or tesseract and ImageMagick on PATH');
  const boxes = imageBoxes(engine, f, found);
  if (!boxes.length) return null;
  const out = path.join(readsDir(id), `${stem(f)}${/\.jpe?g$/i.test(f) ? '.jpg' : '.png'}`);
  fs.mkdirSync(readsDir(id), { recursive: true });
  engine.redact(f, out, boxes);
  fs.chmodSync(out, 0o600);
  return redirect(input, out, `mask2ai: redacted ${count(Object.keys(found).length, 'value')} in ${path.basename(f)} with ${engine.name}`);
};

const loadConfig = cwd => {
  const candidates = [process.env.MASK2AI_CONFIG, cwd && path.join(cwd, '.mask2ai.json'), path.join(os.homedir(), '.mask2ai', 'config.json')].filter(Boolean);
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue;
    try {
      configure(JSON.parse(fs.readFileSync(f, 'utf8')));
      return { file: f };
    } catch (e) {
      return { file: f, error: e.message };
    }
  }
  return null;
};

const pastedImages = (id, input, found) => {
  const imgDir = input.scratchpad_dir && path.join(input.scratchpad_dir, 'images');
  if (!imgDir || !fs.existsSync(imgDir)) return [];
  const engine = imageEngine();
  if (!engine) return [];
  const seenFile = path.join(dir, `${id}.images`);
  const seen = new Set(fs.existsSync(seenFile) ? fs.readFileSync(seenFile, 'utf8').split('\n') : []);
  const blocked = [];
  for (const name of fs.readdirSync(imgDir)) {
    const f = path.join(imgDir, name);
    if (!IMAGE.test(name) || /-redacted\./.test(name) || seen.has(f) || Date.now() - fs.statSync(f).mtimeMs > 10 * 60 * 1000) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(seenFile, f + '\n', { mode: 0o600 });
    const hits = {};
    const boxes = imageBoxes(engine, f, hits);
    if (!boxes.length) continue;
    const out = path.join(imgDir, name.replace(/\.(\w+)$/, '-redacted.png'));
    engine.redact(f, out, boxes);
    Object.assign(found, hits);
    blocked.push({ name, out, count: Object.keys(hits).length });
  }
  return blocked;
};

const fileStatus = () => {
  const pdf = pdfEngine(false);
  const image = imageEngine(false);
  if (process.platform === 'darwin' && (!pdf || !image)) return 'PDF and image reads: compiling the Vision helper';
  return `PDF reads: ${pdf ? pdf.name : 'blocked, install poppler'}, image reads: ${image ? image.name : 'blocked, install tesseract and ImageMagick'}`;
};

const main = () => {
  if (process.argv[2] === 'compile') {
    visionBinary();
    return;
  }
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cfg = loadConfig(input.cwd);
  const id = input.session_id;
  const out = o => process.stdout.write(JSON.stringify(o));
  switch (input.hook_event_name) {
    case 'SessionStart':
      if (process.platform === 'darwin' && !visionBinary(false)) spawn(process.execPath, [__filename, 'compile'], { detached: true, stdio: 'ignore' }).unref();
      out({ systemMessage: `mask2ai active: personal data in prompts and tool output is masked before it reaches the model. ${fileStatus()}` + (cfg ? (cfg.error ? `. Config ${cfg.file} ignored: ${cfg.error}` : `. Config: ${cfg.file}`) : ''), hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Tokens shaped like __PII_EMAIL_a1b2c3__ are personal data masked by the mask2ai plugin. Treat them as opaque literals: copy them verbatim into tool inputs, never guess, expand or alter them.' } });
      break;
    case 'UserPromptSubmit': {
      const found = {};
      const masked = mask(input.prompt, found);
      const images = pastedImages(id, input, found);
      if (masked === input.prompt && !images.length) break;
      save(id, found);
      if (images.length) {
        const list = images.map(i => `${i.name}: ${count(i.count, 'value')} found, redacted copy at ${i.out}`).join('\n');
        out({
          decision: 'block',
          suppressOriginalPrompt: true,
          reason: `mask2ai: personal data found in a pasted image, nothing was sent.\n${list}\n\nAttach the redacted copy instead (drag it into the chat) and resend${masked === input.prompt ? '.' : ' with this masked text:\n\n' + masked}`
        });
        break;
      }
      const copied = process.platform === 'darwin' && spawnSync('pbcopy', { input: masked }).status === 0;
      out({
        decision: 'block',
        suppressOriginalPrompt: true,
        reason: `mask2ai: personal data found in your prompt, nothing was sent. ${copied ? 'A masked copy is in your clipboard: press Edit prompt, select all, paste, send. In the terminal just paste and send' : 'Resend this masked version'}:\n\n${masked}`
      });
      break;
    }
    case 'PostToolUse': {
      const found = {};
      const kind = input.tool_name === 'Read' && input.tool_response && input.tool_response.type;
      if (kind === 'pdf' || kind === 'image') break;
      const updated = deepMap(input.tool_response, s => mask(s, found));
      if (!Object.keys(found).length) break;
      save(id, found);
      out({ systemMessage: `mask2ai: masked ${count(Object.keys(found).length, 'value')} in ${input.tool_name} output`, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: updated } });
      break;
    }
    case 'PreToolUse': {
      const f = input.tool_name === 'Read' && input.tool_input && input.tool_input.file_path;
      if (f && (/\.pdf$/i.test(f) || IMAGE.test(f)) && !f.startsWith(readsDir(id))) {
        const found = {};
        let result;
        try {
          result = /\.pdf$/i.test(f) ? redirectPdf(id, input, found) : redirectImage(id, input, found);
        } catch (e) {
          result = deny(f, `conversion failed: ${String(e.message || e).split('\n')[0]}`);
        }
        save(id, found);
        if (result && result.hookSpecificOutput.updatedInput && input.cwd && path.resolve(f).startsWith(path.resolve(input.cwd) + path.sep)) result.hookSpecificOutput.permissionDecision = 'allow';
        if (result) out(result);
        break;
      }
      if (!hasPlaceholder(JSON.stringify(input.tool_input))) break;
      const map = load(id);
      const restored = deepMap(input.tool_input, s => unmask(s, map));
      const decision = input.permission_mode === 'bypassPermissions' ? { permissionDecision: 'allow' } : {};
      out({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: restored, ...decision } });
      break;
    }
    case 'MessageDisplay':
      if (!hasPlaceholder(input.delta)) break;
      out({ hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: unmask(input.delta, load(id)) } });
      break;
    case 'SessionEnd':
      fs.rmSync(readsDir(id), { recursive: true, force: true });
      prune();
  }
};

if (require.main === module) main();