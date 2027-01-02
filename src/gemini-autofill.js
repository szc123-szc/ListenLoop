/**
 * ListenLoop -> Gemini Web App One-Shot Prompt Autofill
 *
 * Strictly passive & zero side effects during normal Gemini usage:
 * - Only runs when `ytlh_pending_gemini_prompt` exists in chrome.storage.local AND is < 60s old.
 * - Immediately consumes (removes) the pending entry so page reloads never re-insert text.
 * - Fills the Gemini composer input and focuses it so the user simply presses Enter to send.
 */
(function () {
  const PENDING_KEY = 'ytlh_pending_gemini_prompt';
  const MAX_AGE_MS = 60000;
  const MAX_WAIT_MS = 12000;
  const POLL_INTERVAL_MS = 250;

  const EDITOR_SELECTORS = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    '.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'div[contenteditable="true"][aria-label*="Gemini"]',
    'div[contenteditable="true"][aria-label*="prompt"]',
    'div[contenteditable="true"][aria-label*="提示"]',
    'textarea'
  ];

  function findVisibleEditor() {
    for (let i = 0; i < EDITOR_SELECTORS.length; i++) {
      const candidates = document.querySelectorAll(EDITOR_SELECTORS[i]);
      for (let j = 0; j < candidates.length; j++) {
        const el = candidates[j];
        const rect = el.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 12) {
          return el;
        }
      }
    }
    return null;
  }

  function insertPromptIntoEditor(el, text) {
    try {
      el.focus();

      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value.trim().length > 0;
      }

      // 1. Prefer native execCommand('insertText') so Quill / Angular reactive state syncs immediately
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, text);
      } catch (_) {}

      if (el.textContent && el.textContent.trim().length >= Math.min(text.trim().length, 12)) {
        el.classList.remove('ql-blank');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }

      // 2. Fallback: build Quill-compatible <p> lines directly
      el.innerHTML = '';
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const p = document.createElement('p');
        if (lines[i].length === 0) {
          p.appendChild(document.createElement('br'));
        } else {
          p.textContent = lines[i];
        }
        el.appendChild(p);
      }
      el.classList.remove('ql-blank');
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text
        })
      );

      // Move caret to end so pressing Enter immediately sends
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (_) {}

      return Boolean(el.textContent && el.textContent.trim().length > 0);
    } catch (_) {
      return false;
    }
  }

  function showMiniBanner(message) {
    try {
      const bar = document.createElement('div');
      bar.textContent = message;
      bar.style.cssText = [
        'position:fixed',
        'top:16px',
        'right:20px',
        'z-index:2147483647',
        'padding:9px 14px',
        'border-radius:9999px',
        'background:rgba(16,22,34,0.92)',
        'color:#e8f3ff',
        'border:1px solid rgba(10,132,255,0.55)',
        'box-shadow:0 8px 24px rgba(0,0,0,0.36)',
        'font:500 12.5px/1.4 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif',
        'pointer-events:none',
        'transition:opacity 240ms ease'
      ].join(';');
      document.body.appendChild(bar);
      setTimeout(() => {
        bar.style.opacity = '0';
        setTimeout(() => bar.remove(), 260);
      }, 3200);
    } catch (_) {}
  }

  function runAutofill() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;

    chrome.storage.local.get([PENDING_KEY], (res) => {
      if (chrome.runtime?.lastError) return;
      const pending = res?.[PENDING_KEY];
      if (!pending || typeof pending.text !== 'string' || !pending.text.trim()) {
        return;
      }

      const age = Date.now() - Number(pending.createdAt || 0);
      // Always consume immediately (one-shot)
      chrome.storage.local.remove([PENDING_KEY]);

      if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) {
        return;
      }

      const promptText = pending.text;
      const startedAt = Date.now();

      function tryFill() {
        const editor = findVisibleEditor();
        if (editor) {
          // Small settle delay for Angular/Quill hydration after DOM mount
          setTimeout(() => {
            const ok = insertPromptIntoEditor(editor, promptText);
            if (ok) {
              showMiniBanner('ListenLoop 已自动填入提示词，按回车即可发送');
            }
          }, 180);
          return;
        }
        if (Date.now() - startedAt < MAX_WAIT_MS) {
          setTimeout(tryFill, POLL_INTERVAL_MS);
        }
      }

      tryFill();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runAutofill, { once: true });
  } else {
    runAutofill();
  }
})();
