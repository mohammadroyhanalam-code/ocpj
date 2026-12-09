/* Workbench app: no frameworks, no build step. */

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const els = {
    taskBody: $('task-body'),
    taskPane: $('task-pane'),
    switcher: $('switcher'),
    exerciseSelect: $('exercise-select'),
    timer: $('timer'),
    timerClock: $('timer-clock'),
    timerTarget: $('timer-target'),
    timerFill: $('timer-fill'),
    saveState: $('save-state'),
    pythonVersion: $('python-version'),
    fileName: $('file-name'),
    fileDot: $('file-dot'),
    modeChip: $('mode-chip'),
    historyButton: $('history-button'),
    historyCount: $('history-count'),
    saveButton: $('save-button'),
    runButton: $('run-button'),
    runLabel: $('run-label'),
    runKbd: $('run-kbd'),
    runSpinner: $('run-spinner'),
    stopButton: $('stop-button'),
    editor: $('editor'),
    highlightCode: $('highlight-code'),
    gutterLines: $('gutter-lines'),
    resultsBody: $('results-body'),
    resultSummary: $('result-summary'),
    resultsMeta: $('results-meta'),
    drawer: $('drawer'),
    drawerBackdrop: $('drawer-backdrop'),
    drawerBody: $('drawer-body'),
    drawerClose: $('drawer-close'),
    drawerSub: $('drawer-sub'),
    toast: $('toast'),
  };

  const state = {
    data: null,
    exercise: null,
    elapsed: 0,
    solved: false,
    running: false,
    dirty: false,
    editSeq: 0,
    saveTimer: null,
    savePromise: null,
    tickTimer: null,
    history: [],
    lastSaveAt: null,
  };

  let editor = null;
  let toastTimer = null;

  // ── Utilities ─────────────────────────────────────────────────────────────

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatTime(totalSeconds) {
    const total = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  }

  function formatDuration(ms) {
    const value = Number(ms) || 0;
    if (value < 1000) return `${value} ms`;
    return `${(value / 1000).toFixed(2)} s`;
  }

  function formatDate(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso || '');
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  function statusKind(status) {
    if (status === 'passed' || status === 'ok') return 'pass';
    if (status === 'failed' || status === 'error' || status === 'crashed') return 'fail';
    return 'warn';
  }

  function statusLabel(status) {
    return (
      {
        passed: 'passed',
        failed: 'failed',
        error: 'error',
        timeout: 'timed out',
        stopped: 'stopped',
        crashed: 'crashed',
        ok: 'finished',
      }[status] || status || '—'
    );
  }

  function statusGlyph(status) {
    return (
      {
        passed: '✓',
        failed: '✕',
        error: '!',
        timeout: '■',
        stopped: '■',
        crashed: '!',
      }[status] || '·'
    );
  }

  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2400);
  }

  async function fetchJSON(url, options) {
    const response = await fetch(url, options);
    let data = {};
    try {
      data = await response.json();
    } catch (_) {
      data = {};
    }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function postJSON(url, body, keepalive = false) {
    return fetchJSON(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' },
      body: JSON.stringify(body),
      keepalive: Boolean(keepalive),
    });
  }

  // ── Markdown (small, safe subset) ─────────────────────────────────────────

  function inlineMarkdown(text) {
    const codes = [];
    let out = esc(text).replace(/`([^`]+)`/g, (_, code) => {
      codes.push(code);
      return `\u0000${codes.length - 1}\u0000`;
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    out = out.replace(/\u0000(\d+)\u0000/g, (_, index) => `<code>${codes[Number(index)]}</code>`);
    return out;
  }

  function renderMarkdown(markdown) {
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const html = [];
    const paragraph = [];

    const flushParagraph = () => {
      if (!paragraph.length) return;
      html.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`);
      paragraph.length = 0;
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      if (/^\s*$/.test(line)) {
        flushParagraph();
        i += 1;
        continue;
      }

      const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
      if (fence) {
        flushParagraph();
        i += 1;
        const code = [];
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        i += 1;
        const lang = fence[1] ? ` class="language-${esc(fence[1])}"` : '';
        html.push(`<pre><code${lang}>${esc(code.join('\n'))}</code></pre>`);
        continue;
      }

      const heading = /^(#{1,3})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph();
        const level = heading[1].length;
        html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        i += 1;
        continue;
      }

      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
        flushParagraph();
        html.push('<hr>');
        i += 1;
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        flushParagraph();
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        html.push(`<blockquote>${inlineMarkdown(quote.join(' '))}</blockquote>`);
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        flushParagraph();
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i += 1;
        }
        html.push(`<ul>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</ul>`);
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        flushParagraph();
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i += 1;
        }
        html.push(`<ol>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</ol>`);
        continue;
      }

      paragraph.push(line.trim());
      i += 1;
    }

    flushParagraph();
    return html.join('\n');
  }

  // ── Task pane ─────────────────────────────────────────────────────────────

  const LOCK_SVG =
    '<svg class="lock" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.6" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.3 7V5.2a2.7 2.7 0 015.4 0V7" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';

  function renderTask(exercise) {
    const focus = exercise.focus ? `<span class="chip accent">${esc(exercise.focus)}</span>` : '';
    const cases = exercise.tests
      .map(
        (test, index) => `
        <div class="case">
          <div class="case-top">
            <span class="case-index">${pad2(index + 1)}</span>${esc(test.name)}
          </div>
          <code class="case-code">${esc(test.expr)}<span class="arrow">→</span><span class="expected">${esc(test.expect)}</span></code>
        </div>`
      )
      .join('');

    const hidden = exercise.has_hidden
      ? `<div class="case hidden-case">
          <div class="case-top">${LOCK_SVG} Hidden edge case</div>
          <span class="case-note">One more case runs with the others. You will see whether it passes, not what it contains.</span>
        </div>`
      : '';

    els.taskBody.innerHTML = `
      <p class="task-eyebrow">Exercise</p>
      <h1 class="task-title">${esc(exercise.title)}</h1>
      <div class="task-meta">
        ${focus}
        <span class="chip">${exercise.target_minutes} min target</span>
        <span class="chip">${exercise.tests.length} visible${exercise.has_hidden ? ' + 1 hidden' : ''}</span>
      </div>
      <div class="prose">${renderMarkdown(exercise.prompt)}</div>
      <section class="task-tests">
        <h2 class="section-label">Visible tests</h2>
        ${cases}
        ${hidden}
      </section>`;
  }

  function renderEmptyTask() {
    els.taskBody.innerHTML = `
      <div class="empty">
        <div class="empty-mark" aria-hidden="true">{ }</div>
        <p class="task-eyebrow">Nothing assigned</p>
        <h1>The bench is clear.</h1>
        <p class="empty-lead">
          There is no exercise waiting here, and none hiding behind a button. Ask me in chat
          when you want one written for you.
        </p>
        <div class="empty-rule"></div>
        <ul class="empty-list">
          <li>
            <span class="num">01</span>
            <div>
              <strong>One exercise at a time</strong>
              <p>A single idea to practise, a target time, and starter code.</p>
            </div>
          </li>
          <li>
            <span class="num">02</span>
            <div>
              <strong>Visible cases, one hidden edge</strong>
              <p>Run your code and watch each case turn green or red.</p>
            </div>
          </li>
          <li>
            <span class="num">03</span>
            <div>
              <strong>A record you keep</strong>
              <p>Every run and every change stays on this computer.</p>
            </div>
          </li>
        </ul>
        <p class="empty-foot">
          Until then, the scratch editor on the right is yours. No assignment required.
        </p>
      </div>`;
  }

  function renderTaskLoading() {
    els.taskBody.innerHTML = `
      <div class="skeleton">
        <span class="skeleton-line short"></span>
        <span class="skeleton-line title"></span>
        <span class="skeleton-line"></span>
        <span class="skeleton-line"></span>
        <span class="skeleton-line short"></span>
      </div>`;
  }

  // ── Results ───────────────────────────────────────────────────────────────

  function setSummary(kind, text) {
    els.resultSummary.className = `result-summary show${kind ? ` ${kind}` : ''}`;
    els.resultSummary.textContent = text || '';
  }

  function renderResultsEmpty(text) {
    els.resultsBody.innerHTML = `<div class="results-placeholder">${esc(text)}</div>`;
    els.resultSummary.className = 'result-summary';
    els.resultSummary.textContent = '';
    els.resultsMeta.textContent = '';
  }

  function ioRow(label, value, cls = '') {
    return `<div class="io"><span class="io-label">${esc(label)}</span><pre class="io-value ${cls}">${esc(
      value
    )}</pre></div>`;
  }

  function testDetail(test) {
    const rows = [];
    if (test.expr) rows.push(ioRow('call', test.expr));
    if (test.error) {
      rows.push(ioRow('error', test.error, 'error'));
    } else {
      if (test.expected !== undefined && test.expected !== null) {
        rows.push(ioRow('expected', test.expected, 'muted'));
      } else if (test.expect) {
        rows.push(ioRow('expected', test.expect, 'muted'));
      }
      if (test.got !== undefined && test.got !== null) {
        rows.push(ioRow('got', test.got, test.status === 'passed' ? 'good' : 'bad'));
      }
    }
    return `<div class="test-detail" hidden>${rows.join('')}</div>`;
  }

  function testRowHTML(test) {
    const hidden = Boolean(test.hidden);
    const status = test.status || 'pending';
    const label = hidden ? 'Hidden edge case' : test.name || 'case';
    const expandable = !hidden && Boolean(test.expr || test.error || test.got !== undefined);
    const note = statusLabel(status);
    const chevron = expandable
      ? '<svg class="test-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      : '';

    return `<div class="test-row">
      <div class="test-row-head${expandable ? ' expandable' : ''}"${
        expandable ? ' role="button" tabindex="0" aria-expanded="false"' : ''
      }>
        <span class="test-status ${esc(status)}">${statusGlyph(status)}</span>
        <span class="test-name">${esc(label)}</span>
        ${hidden ? '<span class="test-hidden-tag">hidden</span>' : ''}
        <span class="test-note">${esc(note)}</span>
        ${chevron}
      </div>
      ${expandable ? testDetail(test) : ''}
    </div>`;
  }

  function runBanner(status, data) {
    if (status === 'timeout') {
      const limit = data.limit_seconds ? `${data.limit_seconds}s` : 'its time limit';
      return `<div class="run-banner"><div><strong>Stopped after ${esc(
        limit
      )}.</strong> The run hit its time limit and was killed.</div></div>`;
    }
    if (status === 'stopped') {
      return '<div class="run-banner"><div><strong>Stopped.</strong> You ended this run.</div></div>';
    }
    if (status === 'crashed') {
      return `<div class="run-banner error"><div><strong>The runner crashed.</strong> ${
        data.error ? esc(String(data.error).split('\n')[0]) : ''
      }</div></div>`;
    }
    return '';
  }

  function renderAttemptResult(data) {
    const tests = Array.isArray(data.tests) ? data.tests : [];
    const status = data.status || 'failed';
    const expectedTotal = state.exercise
      ? state.exercise.tests.length + (state.exercise.has_hidden ? 1 : 0)
      : tests.length;
    const total = tests.length || Number(data.total) || expectedTotal;
    const passed = tests.length
      ? tests.filter((test) => test.status === 'passed').length
      : Number(data.passed) || 0;

    if (status === 'timeout') setSummary('warn', 'timed out');
    else if (status === 'stopped') setSummary('warn', 'stopped');
    else if (status === 'crashed') setSummary('fail', 'runner error');
    else if (status === 'passed') setSummary('pass', `${passed}/${total} passed`);
    else setSummary('fail', `${passed}/${total} passed`);

    const meta = [];
    if (data.duration_ms !== undefined) meta.push(formatDuration(data.duration_ms));
    if (data.limit_seconds) meta.push(`${data.limit_seconds}s limit`);
    els.resultsMeta.textContent = meta.join(' · ');

    const banner = runBanner(status, data);
    const rows = tests.map(testRowHTML).join('');
    const stdout = data.stdout
      ? `<div class="stdout-block"><h2 class="section-label">Output</h2><pre>${esc(data.stdout)}</pre></div>`
      : '';

    if (!banner && !rows) {
      renderResultsEmpty('This run has no test results.');
      return;
    }

    els.resultsBody.innerHTML = banner + rows + stdout;
    els.resultsBody.scrollTop = 0;
  }

  function renderScratchResult(data) {
    const status = data.status || 'error';
    if (status === 'ok') setSummary('pass', 'finished');
    else if (status === 'timeout') setSummary('warn', 'timed out');
    else if (status === 'stopped') setSummary('warn', 'stopped');
    else setSummary('fail', 'error');

    const meta = [];
    if (data.duration_ms !== undefined) meta.push(formatDuration(data.duration_ms));
    if (data.limit_seconds) meta.push(`${data.limit_seconds}s limit`);
    els.resultsMeta.textContent = meta.join(' · ');

    const banner = runBanner(status, data);
    const output = data.output || '';
    const block = `<div class="stdout-block"><h2 class="section-label">Script output</h2><pre>${esc(
      output || '(no output)'
    )}</pre></div>`;
    els.resultsBody.innerHTML = banner + block;
    els.resultsBody.scrollTop = 0;
  }

  function renderRunning() {
    setSummary('warn', 'running');
    els.resultsMeta.textContent = '';
    els.resultsBody.innerHTML = '<div class="results-placeholder">Running…</div>';
  }

  function renderRunError(message) {
    setSummary('fail', 'run failed');
    els.resultsMeta.textContent = '';
    els.resultsBody.innerHTML = `<div class="run-banner error"><div><strong>Could not run.</strong> ${esc(
      message
    )}</div></div>`;
  }

  // ── Header, timer, switcher ───────────────────────────────────────────────

  function setSaveState(text, kind = '', title = '') {
    els.saveState.textContent = text;
    els.saveState.className = `save-state${kind ? ` ${kind}` : ''}`;
    els.saveState.title = title;
  }

  function renderSwitcher() {
    const list = state.data?.exercises || [];
    els.switcher.hidden = list.length < 2;
    if (list.length < 2) return;
    els.exerciseSelect.innerHTML = list
      .map((exercise) => `<option value="${esc(exercise.id)}">${esc(exercise.title)}</option>`)
      .join('');
    const active = state.exercise?.id || state.data?.active;
    if (active) els.exerciseSelect.value = active;
  }

  function updateSaveMeta() {
    if (!state.lastSaveAt) return;
    setSaveState('Saved', 'saved', `Last saved ${state.lastSaveAt.toLocaleTimeString()}`);
  }

  function updateTimerUI() {
    if (!state.exercise) {
      els.timer.hidden = true;
      return;
    }
    els.timer.hidden = false;
    const target = Math.max(1, state.exercise.target_minutes) * 60;
    const ratio = state.elapsed / target;

    els.timerClock.textContent = formatTime(state.elapsed);
    els.timerTarget.textContent = `/ ${formatTime(target)}`;
    els.timerFill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;

    const solved = Boolean(state.solved);
    els.timer.classList.toggle('solved', solved);
    els.timer.classList.toggle('near', !solved && ratio >= 0.75 && ratio < 1);
    els.timer.classList.toggle('over', !solved && ratio >= 1 && ratio < 2);
    els.timer.classList.toggle('far-over', !solved && ratio >= 2);
    els.timer.title = solved
      ? `Solved in ${formatTime(state.elapsed)} — target ${formatTime(target)}`
      : `Target ${formatTime(target)}`;
  }

  function stopTicker() {
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function startTicker() {
    stopTicker();
    if (!state.exercise || state.solved) return;
    state.tickTimer = setInterval(() => {
      if (!state.exercise || state.solved) return;
      if (document.visibilityState !== 'visible') return;
      state.elapsed += 1;
      updateTimerUI();
      if (state.elapsed > 0 && state.elapsed % 10 === 0) syncTimer();
    }, 1000);
  }

  function syncTimer(keepalive = false) {
    if (!state.exercise) return;
    postJSON(
      '/api/timer',
      { id: state.exercise.id, seconds: state.elapsed },
      keepalive
    ).catch(() => {});
  }

  // ── Saving ────────────────────────────────────────────────────────────────

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => saveNow(false), 750);
  }

  async function saveNow(force = false) {
    if (!editor) return;
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (!force && !state.dirty) return;

    if (state.savePromise) {
      try {
        await state.savePromise;
      } catch (_) {
        /* the previous attempt already reported its own error */
      }
    }

    const isExercise = Boolean(state.exercise);
    const exerciseId = state.exercise?.id || null;
    const code = editor.getValue();
    const seq = state.editSeq;

    setSaveState('Saving…', 'saving');
    const request = isExercise
      ? postJSON('/api/save', { id: exerciseId, code })
      : postJSON('/api/scratch/save', { code });
    state.savePromise = request;

    try {
      await request;
      state.lastSaveAt = new Date();
      if (seq === state.editSeq) {
        state.dirty = false;
        updateSaveMeta();
      } else {
        scheduleSave();
      }
    } catch (error) {
      setSaveState('Save failed', 'error');
      toast(error.message);
    } finally {
      if (state.savePromise === request) state.savePromise = null;
    }
  }

  async function flushSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (state.savePromise) {
      try {
        await state.savePromise;
      } catch (_) {
        /* handled in saveNow */
      }
    }
    if (state.dirty) await saveNow(true);
  }

  function handleEdit() {
    state.editSeq += 1;
    state.dirty = true;
    setSaveState('Unsaved', 'dirty');
    scheduleSave();
  }

  function saveOnExit() {
    if (!editor || !state.dirty) return;
    const isExercise = Boolean(state.exercise);
    const body = isExercise
      ? { id: state.exercise.id, code: editor.getValue() }
      : { code: editor.getValue() };
    postJSON(isExercise ? '/api/save' : '/api/scratch/save', body, true).catch(() => {});
    syncTimer(true);
  }

  // ── Loading exercises ─────────────────────────────────────────────────────

  async function loadExercise(id, options = {}) {
    if (!id) {
      enterFreeMode();
      return;
    }
    await flushSave();
    stopTicker();
    renderTaskLoading();
    try {
      const exercise = await fetchJSON(`/api/exercise?id=${encodeURIComponent(id)}`);
      state.exercise = exercise;
      state.elapsed = Number(exercise.elapsed_seconds) || 0;
      state.solved = Boolean(exercise.solved);
      state.dirty = false;
      state.editSeq = 0;
      state.lastSaveAt = null;
      if (state.data) state.data.active = exercise.id;

      document.body.classList.remove('free-mode');
      els.modeChip.hidden = true;
      els.fileName.textContent = `${exercise.id}.py`;
      els.fileDot.className = `file-dot ${exercise.solved ? 'solved' : 'live'}`;
      els.historyButton.hidden = false;
      els.historyCount.textContent = String(exercise.attempts || 0);
      els.timer.hidden = false;

      renderTask(exercise);
      renderSwitcher();
      editor.setValue(exercise.code || exercise.starter || '', { caret: 'start' });
      editor.scrollToTop();
      els.taskPane.scrollTop = 0;
      setSaveState('Saved', 'saved');
      updateTimerUI();

      if (exercise.last_run?.id) {
        try {
          const attempt = await fetchJSON(
            `/api/attempt?id=${encodeURIComponent(exercise.id)}&attempt=${encodeURIComponent(
              exercise.last_run.id
            )}`
          );
          renderAttemptResult(attempt);
        } catch (_) {
          renderResultsEmpty('The last run could not be loaded.');
        }
      } else {
        renderResultsEmpty('No runs yet. Ctrl+Enter runs your code against the tests.');
      }

      closeDrawer();
      if (!state.solved) startTicker();
      if (options.toast) toast('Exercise assigned.');
    } catch (error) {
      renderResultsEmpty('');
      els.taskBody.innerHTML = `<div class="empty"><p class="task-eyebrow">Not loading</p><h1>Could not load that exercise.</h1><p class="empty-lead">${esc(
        error.message
      )}</p></div>`;
      toast(error.message);
    }
  }

  function enterFreeMode() {
    stopTicker();
    state.exercise = null;
    state.solved = false;
    state.elapsed = 0;
    if (state.data) state.data.active = null;

    document.body.classList.add('free-mode');
    els.fileName.textContent = 'scratch.py';
    els.fileDot.className = 'file-dot live';
    els.modeChip.hidden = false;
    els.timer.hidden = true;
    els.historyButton.hidden = true;
    els.historyCount.textContent = '0';

    renderEmptyTask();
    renderSwitcher();
    editor.setValue(state.data?.scratch || '');
    editor.scrollToTop();
    els.taskPane.scrollTop = 0;
    renderResultsEmpty('Run your script to see its output.');
    setSaveState('Saved', 'saved');
    closeDrawer();
  }

  // ── Running and stopping ──────────────────────────────────────────────────

  function setRunningUI(running) {
    els.runButton.disabled = running;
    els.runLabel.textContent = running ? 'Running' : 'Run';
    els.runSpinner.hidden = !running;
    els.runKbd.hidden = running;
    els.stopButton.hidden = !running;
    if (!running) els.stopButton.disabled = false;
    els.exerciseSelect.disabled = running;
  }

  async function runCode() {
    if (!editor || state.running) return;
    if (!state.exercise && !editor.getValue().trim()) {
      toast('Write something first.');
      return;
    }

    await flushSave();
    state.running = true;
    setRunningUI(true);
    renderRunning();

    const contextId = state.exercise?.id || null;
    try {
      const code = editor.getValue();
      const payload = state.exercise
        ? {
            id: state.exercise.id,
            code,
            elapsed_seconds: state.elapsed,
          }
        : {
            code,
            limit_seconds: 8,
          };

      const data = await postJSON(
        state.exercise ? '/api/run' : '/api/scratch/run',
        payload
      );

      if ((state.exercise?.id || null) !== contextId) return;

      if (state.exercise) {
        state.solved = Boolean(data.solved);
        renderAttemptResult(data);
        state.exercise.attempts = (state.exercise.attempts || 0) + 1;
        els.historyCount.textContent = String(state.exercise.attempts);
        const summary = (state.data?.exercises || []).find((item) => item.id === state.exercise.id);
        if (summary) {
          summary.attempts = state.exercise.attempts;
          summary.solved = state.solved;
        }
        if (state.solved) {
          stopTicker();
          els.fileDot.className = 'file-dot solved';
        }
        updateTimerUI();
        updateSaveMeta();
      } else {
        renderScratchResult(data);
      }
    } catch (error) {
      if ((state.exercise?.id || null) === contextId) renderRunError(error.message);
    } finally {
      state.running = false;
      setRunningUI(false);
    }
  }

  async function stopRun() {
    if (!state.running) return;
    els.stopButton.disabled = true;
    try {
      await postJSON('/api/stop', {});
    } catch (error) {
      toast(error.message);
      els.stopButton.disabled = false;
    }
  }

  // ── History ───────────────────────────────────────────────────────────────

  function openDrawer() {
    els.drawer.hidden = false;
    els.drawerBackdrop.hidden = false;
    els.drawerClose.focus();
  }

  function closeDrawer() {
    const wasOpen = !els.drawer.hidden;
    els.drawer.hidden = true;
    els.drawerBackdrop.hidden = true;
    if (wasOpen && state.exercise) {
      els.historyButton.focus({ preventScroll: true });
    }
  }

  async function openHistory() {
    if (!state.exercise) return;
    openDrawer();
    els.drawerSub.textContent = 'Every run is kept on this computer.';
    els.drawerBody.innerHTML = '<div class="drawer-empty">Loading…</div>';
    try {
      const data = await fetchJSON(`/api/history?id=${encodeURIComponent(state.exercise.id)}`);
      state.history = data.attempts || [];
      renderHistoryList();
    } catch (error) {
      els.drawerBody.innerHTML = `<div class="drawer-empty">${esc(error.message)}</div>`;
    }
  }

  function renderHistoryList() {
    const attempts = state.history || [];
    els.drawerSub.textContent = attempts.length
      ? `${attempts.length} run${attempts.length === 1 ? '' : 's'} kept on this computer.`
      : 'Every run is kept on this computer.';

    if (!attempts.length) {
      els.drawerBody.innerHTML =
        '<div class="drawer-empty">No runs yet. Each run will appear here with its result and the change since the previous run.</div>';
      return;
    }

    els.drawerBody.innerHTML = attempts
      .map((attempt) => {
        const diff = attempt.diffstat || { added: 0, removed: 0 };
        return `<button class="history-item" type="button" data-attempt="${esc(attempt.id)}">
          <div class="history-top">
            <span class="history-time">${esc(formatDate(attempt.created))}</span>
            <span class="history-status ${esc(attempt.status)}">${esc(statusLabel(attempt.status))}</span>
          </div>
          <div class="history-meta">
            <span>${Number(attempt.passed) || 0}/${Number(attempt.total) || 0} passed</span>
            <span>${formatTime(attempt.elapsed_seconds)} on timer</span>
            <span>${formatDuration(attempt.duration_ms)}</span>
            <span class="diffstat"><span class="plus">+${diff.added || 0}</span> <span class="minus">−${
          diff.removed || 0
        }</span></span>
          </div>
        </button>`;
      })
      .join('');
  }

  function renderHistoryDetail(attempt) {
    const tests = Array.isArray(attempt.tests) ? attempt.tests : [];
    const diff = attempt.diffstat || { added: 0, removed: 0 };

    const testList = tests
      .map(
        (test) => `<div class="history-test">
          <span class="dot ${esc(test.status)}"></span>
          <span>${esc(test.hidden ? 'Hidden edge case' : test.name || 'case')}</span>
          <span style="margin-left:auto">${esc(statusLabel(test.status))}</span>
        </div>`
      )
      .join('');

    const diffBlock = attempt.diff
      ? `<details class="diff-details"><summary>Change since previous run · +${diff.added || 0} −${
          diff.removed || 0
        }</summary><pre>${esc(attempt.diff)}</pre></details>`
      : '';

    els.drawerBody.innerHTML = `<div class="history-detail">
      <button class="back-btn" type="button" data-back>← All runs</button>
      <div class="history-top">
        <span class="history-time">${esc(formatDate(attempt.created))}</span>
        <span class="history-status ${esc(attempt.status)}">${esc(statusLabel(attempt.status))}</span>
      </div>
      <h3 class="detail-title">${Number(attempt.passed) || 0}/${Number(attempt.total) || 0} passed</h3>
      <div class="detail-sub">${formatTime(attempt.elapsed_seconds)} on timer · ${formatDuration(
      attempt.duration_ms
    )} · +${diff.added || 0} −${diff.removed || 0}</div>
      <div class="history-tests">${testList}</div>
      <pre class="history-code">${esc(attempt.code || '')}</pre>
      ${diffBlock}
    </div>`;
  }

  async function openAttempt(attemptId) {
    if (!state.exercise) return;
    els.drawerBody.innerHTML = '<div class="drawer-empty">Opening…</div>';
    try {
      const attempt = await fetchJSON(
        `/api/attempt?id=${encodeURIComponent(state.exercise.id)}&attempt=${encodeURIComponent(
          attemptId
        )}`
      );
      renderHistoryDetail(attempt);
    } catch (error) {
      els.drawerBody.innerHTML = `<div class="drawer-empty">${esc(error.message)}</div>`;
    }
  }

  // ── Polling for newly assigned exercises ──────────────────────────────────

  async function pollState() {
    if (document.hidden || state.running || !els.drawer.hidden) return;
    try {
      const data = await fetchJSON('/api/state');
      const previous = state.data?.exercises || [];
      const previousSig = JSON.stringify(
        previous.map((item) => [item.id, item.title, item.attempts, item.solved])
      );
      const nextSig = JSON.stringify(
        (data.exercises || []).map((item) => [item.id, item.title, item.attempts, item.solved])
      );

      if (state.data) {
        state.data.exercises = data.exercises || [];
        state.data.active = data.active;
        state.data.python = data.python;
      }
      els.pythonVersion.textContent = data.python ? `Python ${data.python}` : '';

      if (nextSig !== previousSig) renderSwitcher();

      if (data.active && data.active !== state.exercise?.id) {
        const isNewSet = previousSig !== nextSig;
        await loadExercise(data.active, { toast: isNewSet && !state.exercise });
      } else if (!data.active && state.exercise) {
        enterFreeMode();
      }
    } catch (_) {
      /* the app keeps working offline; the next poll will try again */
    }
  }

  // ── Events ────────────────────────────────────────────────────────────────

  function bindEvents() {
    els.runButton.addEventListener('click', runCode);
    els.stopButton.addEventListener('click', stopRun);
    els.saveButton.addEventListener('click', () => saveNow(true));
    els.historyButton.addEventListener('click', openHistory);
    els.drawerClose.addEventListener('click', closeDrawer);
    els.drawerBackdrop.addEventListener('click', closeDrawer);

    els.exerciseSelect.addEventListener('change', async () => {
      const id = els.exerciseSelect.value;
      if (!id || state.running) return;
      els.exerciseSelect.disabled = true;
      try {
        await flushSave();
        await postJSON('/api/active', { id });
        await loadExercise(id);
      } catch (error) {
        toast(error.message);
        els.exerciseSelect.value = state.exercise?.id || '';
      } finally {
        els.exerciseSelect.disabled = state.running;
      }
    });

    els.resultsBody.addEventListener('click', (event) => {
      const head = event.target.closest('.test-row-head.expandable');
      if (!head) return;
      const row = head.parentElement;
      const detail = row.querySelector('.test-detail');
      const open = row.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
      if (detail) detail.hidden = !open;
    });

    els.resultsBody.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const head = event.target.closest('.test-row-head.expandable');
      if (!head) return;
      event.preventDefault();
      head.click();
    });

    els.drawerBody.addEventListener('click', (event) => {
      if (event.target.closest('[data-back]')) {
        renderHistoryList();
        return;
      }
      const item = event.target.closest('[data-attempt]');
      if (item) openAttempt(item.dataset.attempt);
    });

    document.addEventListener('keydown', (event) => {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) {
        if (event.key === 'Escape') {
          if (!els.drawer.hidden) {
            closeDrawer();
            return;
          }
          if (editor?.isFindOpen()) editor.closeFind();
        }
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'enter') {
        event.preventDefault();
        runCode();
      } else if (key === '.' || event.code === 'Period') {
        event.preventDefault();
        stopRun();
      } else if (key === 's') {
        event.preventDefault();
        saveNow(true);
      } else if (key === 'f') {
        event.preventDefault();
        editor?.openFind();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        syncTimer(true);
        saveOnExit();
      } else {
        updateTimerUI();
      }
    });

    window.addEventListener('pagehide', () => {
      syncTimer(true);
      saveOnExit();
    });

    window.addEventListener('resize', () => editor?.resize());
  }

  // ── Boot ──────────────────────────────────────────────────────────────────

  async function boot() {
    editor = window.WorkbenchEditor({
      textarea: els.editor,
      highlight: els.highlightCode,
      gutter: els.gutterLines,
      onChange: handleEdit,
    });

    bindEvents();

    try {
      const data = await fetchJSON('/api/state');
      state.data = data;
      els.pythonVersion.textContent = data.python ? `Python ${data.python}` : '';
      renderSwitcher();

      if (data.active) {
        await loadExercise(data.active);
      } else {
        enterFreeMode();
      }
    } catch (error) {
      els.taskBody.innerHTML = `<div class="empty">
        <p class="task-eyebrow">Not running</p>
        <h1>Can't reach the workbench.</h1>
        <p class="empty-lead">The local server is not answering at this address. Start it from the project folder and reload this page.</p>
        <p class="empty-foot">${esc(error.message)}</p>
      </div>`;
      els.editor.disabled = true;
      setSaveState('Offline', 'error');
    }

    setInterval(pollState, 5000);
  }

  boot();
})();
