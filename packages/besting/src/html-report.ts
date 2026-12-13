/* eslint-disable max-statements-per-line, pickier/sort-tailwind-classes, general/prefer-template */
/**
 * Self-Contained Interactive HTML Reporter, NDJSON Stream & Live UI Server (`besting/html-report`)
 *
 * Generates zero-CDN standalone HTML reports (`.besting/report/index.html`),
 * emits IDE-friendly NDJSON lifecycle events, and hosts a live interactive
 * `besting ui` test runner over `Bun.serve` + WebSockets.
 */
import type { RunSummary } from './runner'
import * as fs from 'node:fs'
import * as path from 'node:path'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Emit structured NDJSON events compatible with IDE test-explorer integrations.
 */
export function formatNdjsonEvents(summary: RunSummary): string {
  const lines: string[] = []
  lines.push(JSON.stringify({
    type: 'run:start',
    totalFiles: summary.totalFiles,
    timestamp: Date.now(),
  }))
  for (const f of summary.files) {
    lines.push(JSON.stringify({
      type: 'file:start',
      file: f.file,
    }))
    lines.push(JSON.stringify({
      type: f.passed ? 'file:pass' : 'file:fail',
      file: f.file,
      durationMs: Math.round(f.durationMs),
      exitCode: f.exitCode,
      ...(f.flaky ? { flaky: true } : {}),
      ...(f.leakWarning ? { leakWarning: f.leakWarning } : {}),
      ...(!f.passed ? { output: (f.stderr || f.stdout).slice(0, 2000) } : {}),
    }))
  }
  lines.push(JSON.stringify({
    type: 'run:end',
    passed: summary.passed,
    totalFiles: summary.totalFiles,
    passedFiles: summary.passedFiles,
    failedFiles: summary.failedFiles,
    flakyFiles: summary.flakyFiles ?? 0,
    durationMs: Math.round(summary.durationMs),
  }))
  return `${lines.join('\n')}\n`
}

/**
 * Generate a self-contained single-file interactive HTML report (zero external CDN dependencies).
 */
export function generateHtmlReport(summary: RunSummary, options: { title?: string } = {}): string {
  const title = escapeHtml(options.title ?? 'Besting Test Report')
  const dataJson = JSON.stringify(summary).replaceAll('</script>', '<\\/script>')
  const passRate = summary.totalFiles === 0 ? 100 : Math.round((summary.passedFiles / summary.totalFiles) * 100)

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root { --bg: #0b0f17; --card: #121826; --border: #1f2937; --text: #e5e7eb; --muted: #9ca3af; --pass: #22c55e; --fail: #ef4444; --warn: #f59e0b; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 1.4rem; letter-spacing: -0.02em; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .stat { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
    .stat-label { font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .stat-val { font-size: 1.5rem; font-weight: 700; margin-top: 4px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
    input[type="search"] { flex: 1; min-width: 220px; background: var(--card); border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 9px 12px; font-size: 0.9rem; }
    button.pill { background: var(--card); border: 1px solid var(--border); color: var(--text); border-radius: 999px; padding: 7px 14px; cursor: pointer; font-size: 0.82rem; }
    button.pill.active { border-color: var(--accent); color: var(--accent); }
    .file-card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 10px; overflow: hidden; }
    .file-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; cursor: pointer; gap: 12px; }
    .file-head:hover { background: rgba(255,255,255,0.03); }
    .badge { font-size: 0.72rem; font-weight: 700; padding: 3px 8px; border-radius: 6px; text-transform: uppercase; }
    .badge.pass { background: rgba(34,197,94,0.16); color: var(--pass); }
    .badge.fail { background: rgba(239,68,68,0.18); color: var(--fail); }
    .badge.flaky { background: rgba(245,158,11,0.18); color: var(--warn); margin-left: 6px; }
    .file-name { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.88rem; flex: 1; }
    .file-dur { font-size: 0.8rem; color: var(--muted); }
    .file-body { display: none; border-top: 1px solid var(--border); padding: 12px 14px; background: #090d14; }
    .file-card.open .file-body { display: block; }
    .diff-slider { position: relative; max-width: 640px; margin: 12px 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
    .diff-slider img { display: block; width: 100%; height: auto; }
    .diff-overlay { position: absolute; inset: 0; overflow: hidden; border-right: 2px solid var(--accent); }
    .diff-range { width: 100%; margin-top: 6px; }
    .filmstrip { display: flex; gap: 6px; overflow-x: auto; padding: 8px 0; }
    .filmstrip img { height: 72px; border-radius: 4px; border: 1px solid var(--border); }
    pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.8rem; color: #d1d5db; max-height: 360px; overflow: auto; }
  </style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    <span class="badge ${summary.passed ? 'pass' : 'fail'}">${summary.passed ? 'PASSED' : 'FAILED'} (${passRate}%)</span>
  </header>

  <section class="stats">
    <div class="stat"><div class="stat-label">Total Files</div><div class="stat-val">${summary.totalFiles}</div></div>
    <div class="stat"><div class="stat-label">Passed</div><div class="stat-val" style="color:var(--pass)">${summary.passedFiles}</div></div>
    <div class="stat"><div class="stat-label">Failed</div><div class="stat-val" style="color:var(--fail)">${summary.failedFiles}</div></div>
    <div class="stat"><div class="stat-label">Flaky</div><div class="stat-val" style="color:var(--warn)">${summary.flakyFiles ?? 0}</div></div>
    <div class="stat"><div class="stat-label">Duration</div><div class="stat-val">${(summary.durationMs / 1000).toFixed(2)}s</div></div>
  </section>

  <div class="toolbar">
    <input id="search" type="search" placeholder="Filter test files..." />
    <button class="pill active" data-filter="all">All</button>
    <button class="pill" data-filter="passed">Passed</button>
    <button class="pill" data-filter="failed">Failed</button>
    <button class="pill" data-filter="flaky">Flaky</button>
    <button class="pill" data-filter="slowest">Slowest</button>
  </div>

  <main id="list"></main>

  <script>
    const summary = ${dataJson};
    let activeFilter = 'all';
    const listEl = document.getElementById('list');
    const searchEl = document.getElementById('search');

    function render() {
      const q = (searchEl.value || '').toLowerCase();
      let items = summary.files.slice();
      if (activeFilter === 'passed') items = items.filter(f => f.passed);
      else if (activeFilter === 'failed') items = items.filter(f => !f.passed);
      else if (activeFilter === 'flaky') items = items.filter(f => f.flaky);
      else if (activeFilter === 'slowest') items.sort((a, b) => b.durationMs - a.durationMs);
      if (q) items = items.filter(f => f.file.toLowerCase().includes(q));

      listEl.innerHTML = '';
      for (const f of items) {
        const card = document.createElement('div');
        card.className = 'file-card' + (!f.passed ? ' open' : '');
        const head = document.createElement('div');
        head.className = 'file-head';
        head.innerHTML =
          '<span class="badge ' + (f.passed ? 'pass' : 'fail') + '">' + (f.passed ? 'PASS' : 'FAIL') + '</span>' +
          (f.flaky ? '<span class="badge flaky">FLAKY</span>' : '') +
          '<span class="file-name"></span>' +
          '<span class="file-dur">' + Math.round(f.durationMs) + 'ms</span>';
        head.querySelector('.file-name').textContent = f.file;
        head.onclick = () => card.classList.toggle('open');
        const body = document.createElement('div');
        body.className = 'file-body';
        const pre = document.createElement('pre');
        pre.textContent = (f.leakWarning ? '[LEAK] ' + f.leakWarning + '\\n' : '') + (f.stderr || f.stdout || '(no output)');
        body.appendChild(pre);
        if (f.visualDiff) {
          const wrap = document.createElement('div');
          wrap.innerHTML = '<div class="diff-slider"><img src="' + f.visualDiff.baselineDataUrl + '" alt="baseline" /><div class="diff-overlay" style="width:50%"><img src="' + f.visualDiff.actualDataUrl + '" alt="actual" /></div></div><input class="diff-range" type="range" min="0" max="100" value="50" />';
          const range = wrap.querySelector('.diff-range');
          const overlay = wrap.querySelector('.diff-overlay');
          range.oninput = () => { overlay.style.width = range.value + '%'; };
          body.appendChild(wrap);
        }
        if (f.screencastFrames && f.screencastFrames.length) {
          const strip = document.createElement('div');
          strip.className = 'filmstrip';
          for (const frame of f.screencastFrames) {
            const img = document.createElement('img');
            img.src = frame;
            strip.appendChild(img);
          }
          body.appendChild(strip);
        }
        card.appendChild(head);
        card.appendChild(body);
        listEl.appendChild(card);
      }
    }

    searchEl.addEventListener('input', render);
    document.querySelectorAll('button.pill').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('button.pill').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activeFilter = btn.dataset.filter;
        render();
      });
    });
    render();
  </script>
</body>
</html>`
}

export function writeHtmlReport(summary: RunSummary, outputPath: string = '.besting/report/index.html'): string {
  const abs = path.resolve(outputPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, generateHtmlReport(summary), 'utf8')
  return abs
}

export interface BestingUiServerHandle extends AsyncDisposable {
  readonly url: string
  readonly port: number
  stop: () => void
}

/**
 * Start Besting's live interactive web test runner UI over `Bun.serve` + WebSockets.
 */
export function startUiServer(options: {
  port?: number
  runTests: (patterns?: string[]) => Promise<RunSummary>
}): BestingUiServerHandle {
  let latestSummary: RunSummary = {
    passed: true,
    exitCode: 0,
    totalFiles: 0,
    passedFiles: 0,
    failedFiles: 0,
    durationMs: 0,
    files: [],
  }

  const sockets = new Set<{ send: (msg: string) => void }>()
  const broadcast = (payload: unknown): void => {
    const raw = JSON.stringify(payload)
    for (const ws of sockets) {
      try {
        ws.send(raw)
      }
      catch {}
    }
  }

  const triggerRun = async (patterns?: string[]): Promise<RunSummary> => {
    broadcast({ type: 'run:start', patterns: patterns ?? [] })
    latestSummary = await options.runTests(patterns)
    broadcast({ type: 'run:end', summary: latestSummary })
    return latestSummary
  }

  const uiHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Besting Live UI</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #0b0f17; color: #e5e7eb; padding: 24px; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; }
    button { background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 9px 16px; cursor: pointer; font-weight: 600; }
    button.sm { background: #1f2937; padding: 5px 10px; font-size: 0.78rem; }
    .row { display: flex; align-items: center; justify-content: space-between; background: #121826; border: 1px solid #1f2937; border-radius: 8px; padding: 10px 14px; margin-bottom: 8px; gap: 10px; }
    .pass { color: #22c55e; font-weight: 700; }
    .fail { color: #ef4444; font-weight: 700; }
  </style>
</head>
<body>
  <header>
    <h1>Besting Live Test Runner UI</h1>
    <div><span id="status" style="margin-right:12px;color:#9ca3af">Idle</span><button id="runAll">Run All Tests</button></div>
  </header>
  <div id="rows"></div>
  <script>
    const statusEl = document.getElementById('status');
    const rowsEl = document.getElementById('rows');
    function render(summary) {
      rowsEl.innerHTML = '';
      for (const f of summary.files || []) {
        const div = document.createElement('div');
        div.className = 'row';
        div.innerHTML = '<span class="' + (f.passed ? 'pass' : 'fail') + '">' + (f.passed ? 'PASS' : 'FAIL') + '</span><span style="flex:1;font-family:monospace"></span><span>' + Math.round(f.durationMs) + 'ms</span><button class="sm">Re-run</button>';
        div.children[1].textContent = f.file;
        div.children[3].onclick = () => fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patterns: [f.file] }) });
        rowsEl.appendChild(div);
      }
    }
    document.getElementById('runAll').onclick = () => fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'run:start') statusEl.textContent = 'Running...';
      if (msg.type === 'run:end') {
        statusEl.textContent = msg.summary.passed ? 'Passed (' + msg.summary.passedFiles + '/' + msg.summary.totalFiles + ')' : 'Failed (' + msg.summary.failedFiles + ')';
        render(msg.summary);
      }
    };
    fetch('/api/summary').then(r => r.json()).then(render);
  </script>
</body>
</html>`

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port ?? 0,
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === '/ws') {
        if (srv.upgrade(req))
          return undefined as unknown as Response
        return new Response('WebSocket upgrade failed', { status: 400 })
      }
      if (url.pathname === '/api/summary')
        return Response.json(latestSummary)
      if (url.pathname === '/api/run' && req.method === 'POST') {
        return req.json().catch(() => ({})).then(async (body: any) => {
          const summary = await triggerRun(Array.isArray(body?.patterns) ? body.patterns : undefined)
          return Response.json(summary)
        })
      }
      return new Response(uiHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
    websocket: {
      open(ws) { sockets.add(ws) },
      message() {},
      close(ws) { sockets.delete(ws) },
    },
  })

  const port = server.port ?? options.port ?? 0
  const stop = (): void => { server.stop(true) }

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stop,
    async [Symbol.asyncDispose]() { stop() },
  }
}
