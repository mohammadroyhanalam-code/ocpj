/* A small Python editor built on a textarea + highlight overlay.
   No dependencies. Line numbers, indentation, find, and safe editing. */

(() => {
  'use strict';

  const KEYWORDS = new Set(
    ('False None True and as assert async await break class continue def del elif else except ' +
      'finally for from global if import in is lambda nonlocal not or pass raise return try ' +
      'while with yield match case').split(' ')
  );

  const BUILTINS = new Set(
    ('abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod ' +
      'compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset ' +
      'getattr globals hasattr hash help hex id input int isinstance issubclass iter len list ' +
      'locals map max memoryview min next object oct open ord pow print property range repr ' +
      'reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip ' +
      '__import__').split(' ')
  );

  const PAIRS = { '(': ')', '[': ']', '{': '}' };
  const CLOSERS = new Set([')', ']', '}']);
  const INDENT = '    ';
  const LINE_HEIGHT = 22;

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function span(cls, text) {
    return `<span class="tok-${cls}">${escapeHtml(text)}</span>`;
  }

  function highlightPython(source) {
    let out = '';
    let i = 0;
    const n = source.length;

    while (i < n) {
      const ch = source[i];
      const prev = i > 0 ? source[i - 1] : '';
      const startsWord = i === 0 || !/[A-Za-z0-9_]/.test(prev);

      if (ch === '#') {
        let j = source.indexOf('\n', i);
        if (j === -1) j = n;
        out += span('com', source.slice(i, j));
        i = j;
        continue;
      }

      if (startsWord) {
        const strStart = /^(?:[rRbBuUfF]{1,2})?("""|'''|"|')/.exec(source.slice(i));
        if (strStart) {
          const quote = strStart[1];
          let j = i + strStart[0].length;
          if (quote.length === 3) {
            while (j < n) {
              if (source[j] === '\\') { j += 2; continue; }
              if (source.startsWith(quote, j)) { j += 3; break; }
              j += 1;
            }
          } else {
            while (j < n) {
              const d = source[j];
              if (d === '\\') { j += 2; continue; }
              if (d === quote) { j += 1; break; }
              if (d === '\n') break;
              j += 1;
            }
          }
          out += span('str', source.slice(i, j));
          i = j;
          continue;
        }

        const isNumberStart = /[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''));
        if (isNumberStart) {
          const num = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?\d+)?[jJ]?)/.exec(
            source.slice(i)
          );
          if (num) {
            out += span('num', num[0]);
            i += num[0].length;
            continue;
          }
        }
      }

      if (ch === '@' && /[A-Za-z_]/.test(source[i + 1] || '')) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_.]/.test(source[j])) j += 1;
        out += span('dec', source.slice(i, j));
        i = j;
        continue;
      }

      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(source[j])) j += 1;
        const word = source.slice(i, j);

        let k = j;
        while (k < n && (source[k] === ' ' || source[k] === '\t')) k += 1;

        if ((word === 'def' || word === 'class' || word === 'async') && k > j) {
          out += span('kw', word) + source.slice(j, k);
          if ((word === 'def' || word === 'class') && /[A-Za-z_]/.test(source[k] || '')) {
            let m = k;
            while (m < n && /[A-Za-z0-9_]/.test(source[m])) m += 1;
            out += span('fn', source.slice(k, m));
            i = m;
          } else {
            i = k;
          }
          continue;
        }

        if (KEYWORDS.has(word)) out += span('kw', word);
        else if (BUILTINS.has(word)) out += span('bi', word);
        else if (source[k] === '(') out += span('fn', word);
        else out += escapeHtml(word);

        i = j;
        continue;
      }

      out += escapeHtml(ch);
      i += 1;
    }

    return out;
  }

  function createEditor({ textarea, highlight, gutter, onChange }) {
    let findMatches = [];
    let findIndex = -1;
    let findOpen = false;
    let findInput = null;
    let findCount = null;
    let raf = 0;

    const findbar = document.getElementById('findbar');
    const hint = document.getElementById('empty-hint');
    findInput = document.getElementById('find-input');
    findCount = document.getElementById('find-count');
    const findPrev = document.getElementById('find-prev');
    const findNext = document.getElementById('find-next');
    const findClose = document.getElementById('find-close');

    function value() {
      return textarea.value;
    }

    function caretLine() {
      const upto = textarea.value.slice(0, textarea.selectionStart);
      return upto.split('\n').length;
    }

    function renderGutter(active) {
      const count = textarea.value.split('\n').length;
      const parts = [];
      for (let line = 1; line <= count; line += 1) {
        parts.push(`<div class="gutter-line${line === active ? ' active' : ''}">${line}</div>`);
      }
      gutter.innerHTML = parts.join('');
    }

    function syncScroll() {
      const top = textarea.scrollTop;
      const left = textarea.scrollLeft;
      highlight.style.transform = `translate(${-left}px, ${-top}px)`;
      const inner = gutter.firstElementChild;
      if (inner) inner.style.transform = `translateY(${-top}px)`;
      updateActiveLine();
    }

    function updateActiveLine() {
      const active = caretLine();
      const lines = gutter.children;
      for (let i = 0; i < lines.length; i += 1) {
        lines[i].classList.toggle('active', i + 1 === active);
      }
    }

    function refresh() {
      const text = textarea.value;
      highlight.innerHTML = highlightPython(text) + ' ';
      renderGutter(caretLine());
      syncScroll();
      if (hint) hint.hidden = Boolean(text) || !document.body.classList.contains('free-mode');
    }

    function scheduleRefresh() {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        refresh();
      });
    }

    function select(start, end) {
      textarea.setSelectionRange(start, end);
    }

    function insertText(text) {
      let ok = false;
      try {
        ok = document.execCommand && document.execCommand('insertText', false, text);
      } catch (_) {
        ok = false;
      }
      if (!ok) {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText(text, start, end, 'end');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return ok;
    }

    function replaceRange(start, end, text, selStart, selEnd) {
      select(start, end);
      insertText(text);
      if (typeof selStart === 'number') {
        select(selStart, typeof selEnd === 'number' ? selEnd : selStart);
      }
    }

    function lineRange() {
      const text = textarea.value;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const ls = text.lastIndexOf('\n', start - 1) + 1;
      let le;
      if (end > start && text[end - 1] === '\n') {
        le = end - 1;
      } else {
        le = text.indexOf('\n', end);
        if (le === -1) le = text.length;
      }
      return [ls, le];
    }

    function indentSelection(outdent) {
      const [ls, le] = lineRange();
      const block = textarea.value.slice(ls, le);
      const lines = block.split('\n');
      const hadSelection = textarea.selectionStart !== textarea.selectionEnd;
      const caret = textarea.selectionStart;

      if (!outdent) {
        const next = lines.map((line) => INDENT + line).join('\n');
        const selStart = hadSelection ? ls : caret + INDENT.length;
        const selEnd = hadSelection ? le + INDENT.length * lines.length : caret + INDENT.length;
        replaceRange(ls, le, next, selStart, selEnd);
        return;
      }

      let removedBeforeCaret = 0;
      let offset = 0;
      const nextLines = lines.map((line) => {
        const lineStart = ls + offset;
        offset += line.length + 1;
        const m = /^(\t| {1,4})/.exec(line);
        if (!m) return line;
        const remove = m[1].length;
        if (!hadSelection && caret >= lineStart) {
          removedBeforeCaret = Math.min(remove, Math.max(0, caret - lineStart));
        }
        return line.slice(remove);
      });
      const next = nextLines.join('\n');
      let selStart;
      let selEnd;
      if (hadSelection) {
        const removed = block.length - next.length;
        selStart = ls;
        selEnd = Math.max(ls, le - removed);
      } else {
        const newCaret = Math.max(ls, caret - Math.min(removedBeforeCaret, 4));
        selStart = newCaret;
        selEnd = newCaret;
      }
      replaceRange(ls, le, next, selStart, selEnd);
    }

    function autoIndentEnter() {
      const text = textarea.value;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const ls = text.lastIndexOf('\n', start - 1) + 1;
      const line = text.slice(ls, start);
      const base = (/^\s*/.exec(line) || [''])[0];
      const trimmed = line.replace(/\s+$/, '');

      let extra = '';
      if (trimmed.endsWith(':') || /[\(\{\[]\s*$/.test(trimmed)) extra = INDENT;

      const prevChar = text.slice(start - 1, start);
      const nextChar = text.slice(end, end + 1);

      if (start === end && PAIRS[prevChar] && PAIRS[prevChar] === nextChar) {
        const textBlock = '\n' + base + INDENT + '\n' + base;
        replaceRange(start, end, textBlock, start + 1 + base.length + INDENT.length);
        return;
      }

      if (start !== end) {
        replaceRange(start, end, '\n' + base, start + 1 + base.length);
        return;
      }

      insertText('\n' + base + extra);
    }

    function toggleComment() {
      const [ls, le] = lineRange();
      const block = textarea.value.slice(ls, le);
      const lines = block.split('\n');
      const meaningful = lines.filter((line) => line.trim().length > 0);
      if (!meaningful.length) {
        insertText('# ');
        return;
      }
      const allCommented = meaningful.every((line) => /^\s*#/.test(line));
      const nextLines = lines.map((line) => {
        if (!line.trim()) return line;
        if (allCommented) {
          return line.replace(/^(\s*)# ?/, '$1');
        }
        const m = /^(\s*)/.exec(line);
        return m[1] + '# ' + line.slice(m[1].length);
      });
      const next = nextLines.join('\n');
      replaceRange(ls, le, next, ls, ls + next.length);
    }

    function scrollIndexIntoView(index) {
      const before = textarea.value.slice(0, index);
      const line = before.split('\n').length - 1;
      const targetTop = line * LINE_HEIGHT;
      const view = textarea.clientHeight;
      if (targetTop < textarea.scrollTop + LINE_HEIGHT) {
        textarea.scrollTop = Math.max(0, targetTop - LINE_HEIGHT * 2);
      } else if (targetTop > textarea.scrollTop + view - LINE_HEIGHT * 2) {
        textarea.scrollTop = Math.max(0, targetTop - view + LINE_HEIGHT * 3);
      }
      const lineStart = before.lastIndexOf('\n') + 1;
      const column = index - lineStart;
      const approxChar = 8.1;
      const targetLeft = column * approxChar;
      if (targetLeft < textarea.scrollLeft || targetLeft > textarea.scrollLeft + textarea.clientWidth - 80) {
        textarea.scrollLeft = Math.max(0, targetLeft - 80);
      }
    }

    function computeMatches() {
      const needle = findInput.value;
      findMatches = [];
      findIndex = -1;
      if (!needle) {
        updateFindCount();
        return;
      }
      const hay = textarea.value.toLowerCase();
      const lower = needle.toLowerCase();
      let at = hay.indexOf(lower);
      while (at !== -1) {
        findMatches.push(at);
        at = hay.indexOf(lower, at + Math.max(1, lower.length));
      }
      updateFindCount();
    }

    function updateFindCount() {
      if (!findCount) return;
      if (!findInput.value) {
        findCount.textContent = '0/0';
        return;
      }
      findCount.textContent = findMatches.length
        ? `${findIndex >= 0 ? findIndex + 1 : 1}/${findMatches.length}`
        : '0/0';
      findCount.style.color = findMatches.length ? '' : 'var(--red-soft)';
    }

    function jumpTo(index, keepFocus) {
      if (!findMatches.length) return;
      findIndex = (index + findMatches.length) % findMatches.length;
      const start = findMatches[findIndex];
      const end = start + findInput.value.length;
      textarea.focus({ preventScroll: true });
      select(start, end);
      scrollIndexIntoView(start);
      updateFindCount();
      if (keepFocus && findInput) findInput.focus({ preventScroll: true });
    }

    function nextMatch(backwards) {
      if (!findOpen) return;
      if (!findMatches.length) computeMatches();
      if (!findMatches.length) return;
      jumpTo(findIndex + (backwards ? -1 : 1), true);
    }

    function openFind() {
      findOpen = true;
      findbar.hidden = false;
      const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);
      if (selected && !selected.includes('\n') && selected.length < 80) {
        findInput.value = selected;
      }
      findInput.focus();
      findInput.select();
      computeMatches();
      if (findMatches.length) {
        const caret = textarea.selectionStart;
        const at = findMatches.findIndex((index) => index >= caret);
        jumpTo(at === -1 ? 0 : at, true);
      }
    }

    function closeFind() {
      findOpen = false;
      findbar.hidden = true;
      findMatches = [];
      findIndex = -1;
      textarea.focus();
    }

    // ── events ───────────────────────────────────────────────────────────────

    textarea.addEventListener('input', () => {
      scheduleRefresh();
      if (findOpen) computeMatches();
      if (onChange) onChange();
    });

    textarea.addEventListener('scroll', syncScroll, { passive: true });
    textarea.addEventListener('keyup', updateActiveLine);
    textarea.addEventListener('click', updateActiveLine);
    textarea.addEventListener('select', updateActiveLine);
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === textarea) updateActiveLine();
    });

    textarea.addEventListener('keydown', (event) => {
      if (event.isComposing) return;

      if (event.key === 'Tab') {
        event.preventDefault();
        indentSelection(event.shiftKey);
        return;
      }

      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        autoIndentEnter();
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key === '/') {
        event.preventDefault();
        toggleComment();
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) return;

      if (PAIRS[event.key]) {
        event.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        if (start !== end) {
          const selected = textarea.value.slice(start, end);
          replaceRange(start, end, event.key + selected + PAIRS[event.key], start + 1, start + 1 + selected.length);
        } else {
          insertText(event.key + PAIRS[event.key]);
          select(start + 1, start + 1);
        }
        return;
      }

      if (CLOSERS.has(event.key)) {
        const start = textarea.selectionStart;
        if (start === textarea.selectionEnd && textarea.value[start] === event.key) {
          event.preventDefault();
          select(start + 1, start + 1);
          updateActiveLine();
        }
      }
    });

    if (findInput) {
      findInput.addEventListener('input', () => {
        computeMatches();
        if (findMatches.length) {
          const caret = textarea.selectionStart;
          const at = findMatches.findIndex((index) => index >= caret);
          jumpTo(at === -1 ? 0 : at, true);
        }
      });
      findInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          nextMatch(event.shiftKey);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          closeFind();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          findInput.select();
        }
      });
    }

    if (findPrev) findPrev.addEventListener('click', () => nextMatch(true));
    if (findNext) findNext.addEventListener('click', () => nextMatch(false));
    if (findClose) findClose.addEventListener('click', closeFind);

    return {
      getValue: value,
      setValue(text, options = {}) {
        textarea.value = text;
        textarea.scrollTop = 0;
        textarea.scrollLeft = 0;
        if (options.caret === 'start') select(0, 0);
        else if (options.caret === 'end') select(text.length, text.length);
        refresh();
      },
      focus: () => textarea.focus(),
      refresh,
      openFind,
      closeFind,
      isFindOpen: () => findOpen,
      scrollToTop() {
        textarea.scrollTop = 0;
        textarea.scrollLeft = 0;
        syncScroll();
      },
      resize: scheduleRefresh,
    };
  }

  window.WorkbenchEditor = createEditor;
  window.WorkbenchHighlight = highlightPython;
})();
