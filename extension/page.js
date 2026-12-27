// Injected into the ChatGPT and Dola tabs by the control page.
// Defines window.__aivp once per page; the control page calls its functions.
(() => {
  const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch { return ''; } })();
  if (window.__aivp && window.__aivp.version === VERSION) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (sel, root = document) => [...root.querySelectorAll(sel)];
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const firstVisible = (sel) => q(sel).find(isVisible) || null;
  const isEnabled = (b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';

  // A full pointer/mouse sequence: some buttons react to mousedown, not click.
  function realClick(el) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2, button: 0 };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerover', ptr));
    el.dispatchEvent(new MouseEvent('mouseover', base));
    el.dispatchEvent(new PointerEvent('pointerdown', { ...ptr, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
    if (el.focus) el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', { ...ptr, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    el.click();
  }

  async function waitFor(fn, ms, every = 500) {
    const end = Date.now() + ms;
    for (;;) {
      let v = null;
      try { v = fn(); } catch { v = null; }
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(every);
    }
  }

  const isField = (el) => el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
  const textOf = (el) => (isField(el) ? el.value : el.innerText);

  function caretToEnd(el) {
    el.focus();
    if (isField(el)) { el.setSelectionRange(el.value.length, el.value.length); return; }
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function clearEditor(el) {
    caretToEnd(el);
    if (isField(el)) el.select(); else document.execCommand('selectAll', false);
    document.execCommand('delete', false);
  }

  // Types text into a text box (plain or rich-text) the way a user would.
  async function typeInto(el, text) {
    const want = norm(text).slice(0, 40);
    clearEditor(el);
    caretToEnd(el);
    document.execCommand('insertText', false, text);
    await sleep(300);
    if (norm(textOf(el)).includes(want)) return true;
    clearEditor(el);
    if (isField(el)) {
      // Fallback for plain text boxes: set the value the way React expects.
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // Fallback for rich-text boxes: a paste event, which ProseMirror understands.
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }
    await sleep(300);
    return norm(textOf(el)).includes(want);
  }

  function loggedOut(S) {
    if (firstVisible(S.loginButton)) return true;
    if (!S.loginText) return false;
    return q('button,a').some((b) => isVisible(b) && norm(b.textContent) === S.loginText);
  }

  function pressEscape() {
    const t = document.activeElement || document.body;
    for (const type of ['keydown', 'keyup']) {
      t.dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
  }

  function sniffType(b) {
    if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video/mp4';
    if (b[0] === 0x1a && b[1] === 0x45) return 'video/webm';
    return '';
  }

  function dataURLtoBlob(d) {
    const [head, b64] = d.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Blob([u], { type: mime });
  }

  // ------------------------------------------------------------------ overlay
  // (code from an older version of the extension may have left its box: drop it)
  document.querySelectorAll('[data-aivp-overlay]').forEach((e) => e.remove());
  let host = null;
  function setOverlay(text, ask) {
    if (text == null) { if (host) host.remove(); host = null; return; }
    if (!host || !host.isConnected) {
      host = document.createElement('div');
      host.dataset.aivpOverlay = '1';
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
        .box{font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:#15151c;color:#f1f1f4;
             border:1px solid #34343f;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35);padding:10px 12px;width:320px}
        .top{display:flex;align-items:center;gap:8px;font-weight:600;font-size:12px;color:#b8a6ff}
        .dot{width:8px;height:8px;border-radius:50%;background:#7c5cff;animation:p 1.2s ease-in-out infinite}
        @keyframes p{50%{opacity:.25}}
        .x{margin-left:auto;background:none;border:0;color:#9a9aa6;cursor:pointer;font-size:15px;line-height:1;padding:0 2px}
        .msg{margin-top:6px;white-space:pre-wrap}
        .ask{border-color:#f0b341}.ask .top{color:#f0b341}.ask .dot{background:#f0b341}
        .btns{display:none;gap:6px;margin-top:10px}.ask .btns{display:flex}
        .b{flex:1;border:0;border-radius:8px;padding:7px 8px;font:600 12px system-ui,sans-serif;cursor:pointer;background:#2a2a35;color:#fff}
        .b.primary{background:#7c5cff}
        .min .msg,.min .btns{display:none}
      </style>
      <div class="box"><div class="top"><span class="dot"></span><span>AI Video Pipeline</span>
        <button class="x" title="Minimise">&#8211;</button></div>
        <div class="msg"></div>
        <div class="btns"><button class="b primary" data-a="continue">Continue</button>
        <button class="b" data-a="skip">Skip scene</button><button class="b" data-a="stop">Stop</button></div></div>`;
      const box = root.querySelector('.box');
      root.querySelector('.x').onclick = () => box.classList.toggle('min');
      root.querySelectorAll('[data-a]').forEach((b) => {
        b.onclick = () => {
          try { chrome.runtime.sendMessage({ type: 'aivp-user', action: b.dataset.a }); } catch { /* page reloaded */ }
          box.classList.remove('ask');
        };
      });
      document.documentElement.appendChild(host);
    }
    const box = host.shadowRoot.querySelector('.box');
    host.shadowRoot.querySelector('.msg').textContent = text;
    box.classList.toggle('ask', !!ask);
    if (ask) box.classList.remove('min');
  }

  // ------------------------------------------------------------------ shared
  const bodyLines = () => (document.body ? document.body.innerText : '').split('\n').map(norm).filter(Boolean);

  // Looks for new text on the page saying the credits ran out, too many videos are
  // running at once ("busy"), or the generation failed.
  // The lines to look at: what's new since Send was pressed or, on a page opened later, the
  // lines after the prompt (Dola's answer to it). Otherwise every line.
  // page lines without the sidebar (its chat titles come from old prompts)
  function pageLines() {
    const side = new Set(q('nav, aside, [data-testid*="sidebar" i], [data-testid*="leftside" i]')
      .flatMap((e) => (e.innerText || '').split('\n').map(norm)));
    return bodyLines().filter((l) => !side.has(l));
  }
  function problemLines(prompt) {
    const lines = pageLines();
    const base = window.__aivpBaseline;
    if (base && base.size) return lines.filter((l) => !base.has(l));
    const key = norm(String(prompt || '').split('\n')[0]).toLowerCase().slice(0, 32);
    if (key.length >= 8) {
      let at = -1;
      lines.forEach((l, i) => { if (l.toLowerCase().includes(key)) at = i; });
      if (at >= 0) return lines.slice(at + 1);
    }
    return lines;
  }
  function findProblem(S, prompt, kinds = ['nocredits', 'highdemand', 'busy', 'refused', 'failed']) {
    const p = norm(prompt).toLowerCase();
    const sets = { nocredits: S.noCreditsPatterns, highdemand: S.highDemandPatterns, busy: S.busyPatterns, refused: S.refusedPatterns, failed: S.failPatterns };
    const busyRes = (S.busyPatterns || []).map((x) => new RegExp(x, 'i'));
    const tests = kinds.filter((k) => k !== 'busy').map((k) => [k, (sets[k] || []).map((x) => new RegExp(x, 'i'))]);
    for (const l of problemLines(prompt)) {
      if (l.length > 300) continue;
      if (p && p.includes(l.toLowerCase())) continue;
      // "too many videos at once" wins over "limit reached" wording in the same line
      if (busyRes.some((r) => r.test(l))) { if (kinds.includes('busy')) return { kind: 'busy', text: l }; continue; }
      for (const [kind, res] of tests) if (res.some((r) => r.test(l))) return { kind, text: l };
    }
    return null;
  }
  // An "out of credits / limit reached" message anywhere on the page right now.
  function limitShowing(S) {
    const res = (S.noCreditsPatterns || []).map((x) => new RegExp(x, 'i'));
    return pageLines().find((l) => l.length < 200 && res.some((r) => r.test(l))) || '';
  }

  function promptAnchor(S, prompt) {
    const first = norm(String(prompt || '').split('\n')[0]).toLowerCase();
    if (!first) return null;
    const key = first.slice(0, 100);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let match = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.data.length < key.length || !norm(n.data).toLowerCase().includes(key)) continue;
      const el = n.parentElement;
      if (el && !el.closest('nav,aside,header,textarea,[contenteditable],script,style,[data-testid*="sidebar" i]') && isVisible(el)) match = el;
    }
    return match;
  }

  // Scope fallback downloads to the result. Dola also has a prominent
  // "Download for Windows" button in the header of every chat.
  function downloadControl(S, root, anchor, requireVideo = false) {
    const candidates = q(`${S.downloadButtons},button,[role=button],a`, root);
    for (const el of candidates) {
      const b = el.closest('button,[role=button],a') || el;
      if (!isEnabled(b) || !isVisible(b) || b.closest(S.ignoreVideosInside)) continue;
      if (anchor && !(anchor.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const label = [b.innerText, b.title, b.getAttribute('aria-label'), b.getAttribute('data-testid'),
        el.getAttribute('data-testid'), el.getAttribute('class')].filter(Boolean).join(' ');
      if (/windows|desktop|mobile|client|android|iphone|app\b|image|photo|\.exe\b/i.test(label)) continue;
      const file = b.getAttribute('download') || b.getAttribute('href') || '';
      if (/\.((?:mp4|mov|webm))(?:$|[?#])/i.test(file)) return b;
      if (!/\bdownload\b|_download|download_/i.test(label) && !b.hasAttribute('download')) continue;
      if (!requireVideo || /video/i.test(label) || b.closest('[data-testid*="video" i],[class*="video" i]')) return b;
    }
    return null;
  }

  function watchResult(read, ms) {
    return new Promise((resolve, reject) => {
      let pending, fallback, timeout;
      const events = ['load', 'loadedmetadata', 'loadeddata', 'canplay'];
      const observer = new MutationObserver(() => {
        if (!pending) pending = setTimeout(check, 80);
      });
      function finish(result, error) {
        observer.disconnect();
        for (const event of events) document.removeEventListener(event, check, true);
        clearTimeout(pending);
        clearTimeout(timeout);
        clearInterval(fallback);
        if (error) reject(error);
        else resolve(result);
      }
      function check(event) {
        if (event?.type === 'load' && event.target.tagName !== 'IMG') return;
        clearTimeout(pending);
        pending = null;
        try {
          const result = read();
          if (result || event === 'timeout') finish(result || null);
        } catch (e) { finish(null, e); }
      }
      observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['src', 'href', 'data-src', 'data-message-complete', 'aria-busy', 'disabled'] });
      for (const event of events) document.addEventListener(event, check, true);
      fallback = setInterval(check, 650);
      timeout = setTimeout(() => check('timeout'), ms);
      check();
    });
  }

  // The video that belongs to a prompt: the first video after the prompt's text on the page.
  function videoForPrompt(S, prompt, exclude) {
    const first = norm(String(prompt).split('\n')[0]).toLowerCase();
    const key = first.slice(0, 32);
    if (key.length < 8) return null;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const holders = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.data.length >= 8 && norm(n.data).toLowerCase().includes(key)) {
        const el = n.parentElement;
        if (el && !el.closest('[contenteditable]') && !el.closest('textarea')) holders.push(el);
      }
    }
    for (const h of holders) {
      for (let a = h.parentElement, d = 0; a && d < 10; a = a.parentElement, d++) {
        const vids = q('video', a).filter((v) => !v.closest(S.ignoreVideosInside) &&
          (h.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING));
        if (!vids.length) continue;
        const src = vids.map(videoSrc).find((x) => x && !exclude.has(x));
        return src || null;
      }
    }
    return null;
  }

  const revealed = new WeakSet();
  function revealVideo(S, anchor) {
    // Some finished cards create the actual <video> only when Play is clicked.
    const play = q('[aria-label^="play" i],[title^="play" i],[data-testid*="play" i],button,[role=button]').find((b) => {
      if (revealed.has(b) || !isVisible(b) || !isEnabled(b) || b.closest(S.ignoreVideosInside)) return false;
      if (!(anchor.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      const label = norm(b.getAttribute('aria-label') || b.title || b.innerText);
      return /^play video$/i.test(label) || (/^play$/i.test(label) &&
        b.closest('[class*="video" i],[data-testid*="video" i]') && !b.closest('[aria-busy=true]'));
    });
    if (play) { revealed.add(play); realClick(play); }
  }

  function videoResult(S, prompt, seen, allowAny, pending) {
    const videos = q('video').filter((v) => !v.closest(S.ignoreVideosInside));
    const links = q('a[href]').filter((a) => /\.(mp4|webm|mov)(?:$|[?#])/i.test(a.href) && !a.closest(S.ignoreVideosInside));
    const anchor = promptAnchor(S, prompt);
    if (!anchor && !allowAny) return null;
    const follows = (v) => !anchor || !!(anchor.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING);
    const video = videos.findLast((v) => follows(v) && !seen.has(videoSrc(v)) && (isVisible(v) || v.readyState >= 1));
    const link = links.findLast((a) => follows(a) && !seen.has(a.href));
    const src = video && videoSrc(video);
    if (pending && pending.src !== src) { pending.src = src; pending.since = Date.now(); }
    const settled = pending && Date.now() - pending.since > 500;
    if (link || (src && !video.error && (video.readyState >= 1 || video.preload === 'none' || settled))) {
      return { status: 'done', src: link?.href || src };
    }
    if (!video && !anchor) return null;
    if (!video && videos.some(follows)) return null; // already collected or excluded
    const button = downloadControl(S, document, anchor, true);
    if (button && seen.has(button.href)) return null;
    if (button && (anchor || video) && !button.closest('[aria-busy=true]')) return { status: 'done', src: src || '' };
    if (anchor && !src) revealVideo(S, anchor);
    return null;
  }

  // Watches for a finished video. On a page of its own (allowAny) that can also be a card with
  // only a Play or Download button; on a shared page only this prompt's own video counts.
  async function watchVideo(S, prompt, exclude, allowAny, ms, revisit) {
    const seen = new Set(exclude || []);
    const pending = {}, own = {};
    const result = await watchResult(() => {
      if (revisit && loggedOut(S) && !q('video').length) return { status: 'loggedout', warning: highDemandText(S) };
      const src = videoForPrompt(S, prompt, seen);
      if (src) {
        if (own.src !== src) { own.src = src; own.since = Date.now(); }
        return Date.now() - own.since > 500 ? { status: 'done', src } : null;
      }
      const problem = findProblem(S, prompt, ['nocredits', 'refused', 'failed']);
      if (problem) return { status: problem.kind, text: problem.text };
      return allowAny ? videoResult(S, prompt, seen, true, pending) : null;
    }, ms);
    if (result) return result;
    const pct = (document.body.innerText.match(/\b(\d{1,3})\s?%/g) || []).pop();
    return { status: 'waiting', progress: pct || '' };
  }

  // ---- Dola's aspect ratio + length controls (a panel with ratio tiles and a 4–10s slider,
  // or separate menus on some versions)
  function pressKey(el, key) {
    for (const type of ['keydown', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
    }
  }
  const secondsIn = (text) => {
    const match = norm(text).match(/(?:^|[^\d])(\d{1,2})\s*s(?:ecs?|econds?)?\b/i);
    return match ? Number(match[1]) : null;
  };
  const controlText = (e) => norm(e.innerText || e.textContent || e.getAttribute('aria-label') || e.title);
  function panelButtons(S, duration = false) {
    const buttons = new Set((duration ? [S.durationButton, S.ratioButton] : [S.ratioButton, S.durationButton])
      .map(firstVisible).filter(Boolean));
    const box = firstVisible(S.composer) || firstVisible(S.editor)?.closest('form') || document;
    if (box !== document && !buttons.size) {
      // The combined chat trigger can be an unlabelled div containing two spans.
      const combined = q('div,span', box).findLast((b) => b.children.length < 8 && isVisible(b) &&
        /^(?:auto|\d+:\d+)\s*[·•|]\s*\d{1,2}\s*s$/i.test(controlText(b)) && !b.closest('[contenteditable]'));
      if (combined) buttons.add(combined.closest('button,[role=button],[aria-haspopup]') || combined);
    }
    for (const b of q('button,[role=button],[aria-haspopup],[data-testid^="chat_input_action"]', box)) {
      const t = controlText(b);
      if (isVisible(b) && !b.closest('[role=menu],[role=listbox]') && !/model/i.test(t) &&
          (secondsIn(t) || /\d{1,2}\s*:\s*\d{1,2}|\bauto\b|ratio|duration/i.test(t))) buttons.add(b);
    }
    const matches = (b) => duration ? !!secondsIn(controlText(b)) || b.matches(S.durationButton)
      : /auto|ratio|\d:\d/i.test(controlText(b)) || b.matches(S.ratioButton);
    return [...buttons].sort((a,b) => matches(b) - matches(a));
  }
  function readLength(S) {
    for (const b of panelButtons(S, true)) {
      const n = secondsIn(controlText(b));
      if (n) return n;
    }
    return null;
  }
  function clickableOf(el) {
    return el.closest('button,[role=button],[role=radio],[role=option],[role=menuitem],[role=menuitemradio],label,li') || el;
  }
  async function openPanelFor(S, found, duration = false) {
    if (found()) return true;
    for (const b of panelButtons(S, duration)) {
      if (!isVisible(b) || !isEnabled(b)) continue;
      realClick(b);
      if (await waitFor(found, 950, 50)) return true;
      pressEscape();
      await sleep(90);
    }
    return false;
  }

  async function setRatio(S, ratio) {
    const matches = () => panelButtons(S).some((b) => controlText(b).toLowerCase().includes(ratio.toLowerCase()));
    if (matches()) return `aspect ratio ${ratio}`;
    const option = () => {
      const btns = panelButtons(S);
      return q('body *').findLast((e) => e.children.length <= 2 && norm(e.textContent).toLowerCase() === ratio.toLowerCase() &&
        isVisible(e) && !btns.some((b) => b.contains(e)) && !e.closest('[data-state=closed]'));
    };
    if (!(await openPanelFor(S, option))) return `couldn't find aspect ratio ${ratio}, keeping Dola's choice`;
    realClick(clickableOf(option()));
    await waitFor(matches, 450, 50);
    return `aspect ratio ${ratio}`;
  }

  // The chat popover has a Duration heading, a thumb label, and two endpoints.
  // Some builds draw the track with divs and expose no role or aria values.
  function durationBox() {
    const label = q('div,span,p,label,h3,h4').find((e) => e.children.length < 2 &&
      /^(?:video )?(?:duration|length)$/i.test(norm(e.textContent)) && isVisible(e) && !e.closest('[data-state=closed]'));
    for (let box = label?.parentElement, d = 0; box && box !== document.body && d < 5; box = box.parentElement, d++) {
      if (box.querySelector('input[type=range],[role=slider]') || (box.innerText.match(/\d{1,2}\s*s\b/gi) || []).length >= 2) return box;
    }
    return null;
  }
  const lengthOf = (e) => /^\d{1,2}\s*s(?:ecs?|econds?)?\b/i.test(norm(e.textContent)) ? secondsIn(e.textContent) : null;
  const playerControl = 'video,audio,[data-state=closed],[class*="player" i],[aria-label*="volume" i],[aria-label*="seek" i]';
  function findSlider(box) {
    const sl = q('input[type=range],[role=slider]', box || document).find((e) => isVisible(e) && !e.closest(playerControl) &&
      (box || e.closest('[role=dialog],[role=menu],[data-radix-popper-content-wrapper]') ||
        /duration|length/i.test(e.getAttribute('aria-label') || '') || Number(e.max || e.getAttribute('aria-valuemax')) >= 4 &&
        Number(e.max || e.getAttribute('aria-valuemax')) <= 15));
    if (sl || !box) return sl;
    if (q('[role=menuitem],[role=option],[role=radio],button', box).some(lengthOf)) return null;
    // Use the thin, full-width rail, never the wide parent containing both rows of ratio tiles.
    const width = box.getBoundingClientRect().width;
    const rail = q('*', box).filter((el) => {
      const r = el.getBoundingClientRect();
      return !norm(el.textContent) && isVisible(el) && r.width > width * .65 && r.height >= 3 && r.height <= 32;
    }).sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width ||
      a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0];
    if (rail) return rail;
    // A rail painted with a CSS pseudo-element has no node of its own.
    const marks = sliderMarks(box);
    if (marks.length === 3 && marks[1].top > marks[0].bottom && Math.abs(marks[2].top - marks[1].top) < 5 &&
        marks[2].right - marks[1].left > width * .65) return box;
    return null;
  }
  function sliderMarks(box) {
    return q('*', box).filter((e) => !e.children.length && lengthOf(e) && isVisible(e))
      .map((e) => e.getBoundingClientRect()).sort((a,b) => a.top - b.top || a.left - b.left);
  }
  function lengthItems(S, box) {
    const trig = panelButtons(S, true);
    const sel = '[role=menuitem],[role=menuitemradio],[role=option],[role=radio],[role=tab],button,[role=button],[role=listbox] li';
    return q(box ? sel + ',div,span,li,label' : sel, box || document)
      .filter((e) => lengthOf(e) && isVisible(e) && !e.closest('[data-state=closed],[aria-disabled=true],[disabled]') &&
        !trig.some((b) => b.contains(e)) && !e.closest(playerControl))
      .filter((e, i, all) => !all.some((o) => o !== e && e.contains(o)));
  }
  function sliderInfo(S, sl, box) {
    const labels = box ? q('*', box).filter((e) => !e.children.length && isVisible(e)).map(lengthOf).filter(Boolean) : [];
    const input = sl.tagName === 'INPUT';
    const min = Number(sl.min || sl.getAttribute('aria-valuemin') || (labels.length ? Math.min(...labels) : 4));
    const max = Number(sl.max || sl.getAttribute('aria-valuemax') || (labels.length ? Math.max(...labels) : 10));
    const value = input ? sl.value : sl.getAttribute('aria-valuenow');
    const now = value != null && value !== '' ? Number(value) : secondsIn(sl.getAttribute('aria-valuetext')) || readLength(S);
    return { min, max, now, step: Number(sl.step || sl.getAttribute('aria-valuestep')) || 1 };
  }
  function setRange(input, v) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(input, String(v));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function dragSlider(sl, from, to, y) {
    const target = document.elementFromPoint(from, y) || sl;
    const fire = (el, type, x, buttons) => {
      const pointer = type.startsWith('pointer');
      const EventType = pointer ? PointerEvent : MouseEvent;
      el.dispatchEvent(new EventType(type, { bubbles: true, cancelable: true, composed: true,
        pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: x, clientY: y, buttons, button: 0 }));
    };
    fire(target, 'pointerdown', from, 1);
    fire(target, 'mousedown', from, 1);
    await sleep(25); // allow a custom slider to install document drag listeners
    for (let i = 1; i <= 4; i++) {
      const x = from + (to - from) * i / 4;
      fire(target, 'pointermove', x, 1);
      fire(target, 'mousemove', x, 1);
    }
    fire(target, 'pointerup', to, 0);
    fire(target, 'mouseup', to, 0);
    if (from === to) fire(target, 'click', to, 0);
  }

  async function moveSlider(S, sl, box, target) {
    const info = () => sliderInfo(S, sl, box);
    const reached = () => info().now === target || readLength(S) === target;
    if (sl.tagName === 'INPUT') {
      setRange(sl, target);
      await sleep(80);
      if (reached()) return;
    }
    if (sl.getAttribute('role') === 'slider') {
      sl.focus();
      for (let i = 0; i < 15 && !reached(); i++) {
        const prev = info().now;
        if (prev == null) break;
        pressKey(sl, prev > target ? 'ArrowLeft' : 'ArrowRight');
        if (!await waitFor(() => info().now !== prev, 160, 35)) break;
      }
      if (reached()) return;
    }
    const { min, max, now } = info();
    if (!(max > min)) return;
    let track = sl;
    while (track && track !== document.body && track.getBoundingClientRect().width < 65) track = track.parentElement;
    if (!track || track === document.body) return;
    let r = track.getBoundingClientRect();
    if (sl === box) {
      const [thumb, left, right] = sliderMarks(box);
      r = { left: left.left, width: right.right - left.left, top: thumb.bottom, height: left.top - thumb.bottom };
    }
    const x = (n) => r.left + Math.max(1, Math.min(r.width - 1, (n - min) / (max - min) * r.width));
    const y = r.top + r.height / 2;
    await dragSlider(track, x(target), x(target), y);
    if (!await waitFor(reached, 220, 40) && now != null) {
      await dragSlider(track, x(now), x(target), y);
      await waitFor(reached, 350, 40);
    }
  }

  async function setLength(S, secs) {
    const result = (target, offered, actual) => {
      const verified = !!target && actual === target;
      const note = verified
        ? `length ${target}s${target !== secs ? ` (requested ${secs}s, closest available)` : ''}`
        : `couldn't verify ${target || secs}s on Dola${actual ? ` (shows ${actual}s)` : ''}`;
      return { note, length: actual, target, verified, offered };
    };
    if (readLength(S) === secs) return result(secs, [], secs);
    const controls = () => {
      const box = durationBox();
      const slider = findSlider(box);
      const items = slider ? [] : lengthItems(S, box);
      if (!slider && items.length && items.every((e) => !e.closest('button,[role=menuitem],[role=radio],[role=option],[role=button],li')) &&
          new Set(items.map(lengthOf)).size < items.length) return null;
      return slider || items.length ? { box, slider, items } : null;
    };
    if (!await openPanelFor(S, controls, true)) return result(secs, [], readLength(S));
    const panel = controls();
    if (!panel) return result(secs, [], readLength(S));
    const { slider, box, items } = panel;
    let target, offered, selected = null;
    if (slider) {
      const { min, max, step } = sliderInfo(S, slider, box);
      target = Math.min(max, Math.max(min, min + Math.round((secs - min) / step) * step));
      offered = [min, max];
      await moveSlider(S, slider, box, target);
      selected = sliderInfo(S, slider, box).now;
    } else {
      offered = [...new Set(items.map(lengthOf))].sort((a, b) => a - b);
      target = [...offered].sort((a,b) => Math.abs(a - secs) - Math.abs(b - secs) || b - a)[0];
      const item = clickableOf(items.find((e) => lengthOf(e) === target));
      realClick(item);
      await waitFor(() => readLength(S) === target || item.matches('[aria-checked=true],[aria-selected=true],[data-state=checked]'), 650, 50);
      if (item.matches('[aria-checked=true],[aria-selected=true],[data-state=checked]')) selected = target;
    }
    pressEscape();
    await sleep(100);
    const shown = readLength(S);
    return result(target, offered, shown ?? selected);
  }

  const notMine = (S) => (i) => !(S.userMessage && i.closest(S.userMessage));
  const transcriptLen = (S) => { const t = S.transcript && document.querySelector(S.transcript); return norm((t || document.body).innerText).length; };
  const imgSrcs = (S) => q(S.images).filter(notMine(S)).map((i) => i.currentSrc || i.src).filter(Boolean);
  const videoSrc = (v) => v.currentSrc || v.src || v.querySelector('source[src]')?.src || v.dataset.src || '';

  async function fetchDataURL(src, video = false) {
    const signal = AbortSignal.timeout(60000);
    let r;
    try { r = await fetch(src, { credentials: 'include', signal }); }
    catch (e) {
      if (!video || !/^https?:/i.test(src)) throw e;
      r = await fetch(src, { credentials: 'omit', signal });
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    let blob = await r.blob();
    if (video || !/^(image|video)\//.test(blob.type)) {
      const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      const t = sniffType(head);
      if (video && !t.startsWith('video/')) throw new Error('Dola did not return an MP4 or WebM file');
      if (t) blob = new Blob([blob], { type: t });
    }
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // ---- Dola's own account menu
  // The account button at the bottom of Dola's sidebar opens a menu with the accounts logged in
  // on this browser (more under "More Accounts"), plus "Add Account" and "Log Out".
  const MENU_WORDS = /^(settings|favou?rites|download desktop app|download mobile app|download app|subscription|upgrade|more accounts|add account|log ?out|sign out|help( center)?|feedback|language|theme|appearance|about|privacy policy|terms of service|new)$/i;
  const hasText = (e) => !!norm(e.textContent);
  const leafTexts = (root) => (root ? q('*', root) : []).filter((e) => isVisible(e) && hasText(e) && ![...e.children].some(hasText))
    .map((e) => norm(e.textContent));
  const isName = (t) => t.length >= 2 && t.length <= 60 && !MENU_WORDS.test(t) && !/^[A-Z0-9]{1,3}$/.test(t) && !/^\d+$/.test(t);
  const namesIn = (root) => [...new Set(leafTexts(root).filter(isName))];
  const nameIn = (el) => namesIn(el).sort((a, b) => b.length - a.length)[0] || '';
  // deepest visible elements whose whole text matches
  function textEls(re, root = document.body) {
    const hits = q('*', root).filter((e) => e.children.length < 10 && isVisible(e) && re.test(norm(e.textContent)));
    return hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)));
  }
  const centerHit = (el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  };
  function profileButton() {
    const H = innerHeight, W = innerWidth;
    const cands = q('button,[role=button],a,li,div').filter((e) => {
      if (!isVisible(e)) return false;
      const r = e.getBoundingClientRect();
      if (r.left > Math.min(520, W / 2) || r.bottom < H - 170 || r.height < 20 || r.height > 100 || r.width > 520) return false;
      const t = norm(e.textContent);
      if (t.length < 2 || t.length > 70 || !e.querySelector('img,svg,[class*=avatar i]') || !nameIn(e)) return false;
      const hit = centerHit(e);
      return !!hit && (hit === e || e.contains(hit));
    });
    const key = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.bottom / 14), r.width * r.height]; };
    cands.sort((a, b) => { const x = key(a), y = key(b); return y[0] - x[0] || x[1] - y[1]; });
    return cands[0] || null;
  }
  const profileName = () => { const b = profileButton(); return b ? nameIn(b) : ''; };
  const logoutEl = () => textEls(/^log ?out$/i)[0] || null;
  const addAccountEl = () => textEls(/^add account$/i)[0] || null;
  // the menu box around an item: the biggest ancestor that is still menu-sized
  function boxAround(el, mustNot) {
    let best = null;
    for (let a = el && el.parentElement; a && a !== document.body; a = a.parentElement) {
      const r = a.getBoundingClientRect();
      if (r.width > 620 || r.height > Math.max(700, innerHeight * 0.9)) break;
      if (mustNot && a.contains(mustNot)) break;
      best = a;
    }
    return best;
  }
  async function openAccountMenu() {
    if (logoutEl()) return { ok: true };
    const b = profileButton();
    if (!b) return { ok: false, why: 'no account button found at the bottom of the sidebar' };
    for (const target of [centerHit(b) || b, b]) {
      realClick(target);
      if (await waitFor(logoutEl, 2500, 150)) return { ok: true };
    }
    return { ok: false, why: `clicking "${nameIn(b)}" didn't open a menu with Log Out` };
  }
  async function openMore(root) {
    if (addAccountEl()) return addAccountEl();
    const m = textEls(/^more accounts$/i, root)[0];
    if (!m) return null;
    const it = m.closest('[role=menuitem],[role=button],button,li,a') || m;
    const r = it.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const t of ['pointerover', 'pointerenter', 'pointermove']) it.dispatchEvent(new PointerEvent(t, { ...base, pointerId: 1, pointerType: 'mouse' }));
    for (const t of ['mouseover', 'mouseenter', 'mousemove']) it.dispatchEvent(new MouseEvent(t, base));
    if (await waitFor(addAccountEl, 1500, 150)) return addAccountEl();
    realClick(m);
    if (await waitFor(addAccountEl, 1500, 150)) return addAccountEl();
    if (it.focus) it.focus();
    pressKey(it, 'ArrowRight');
    return waitFor(addAccountEl, 1500, 150);
  }
  function closeMenus() { pressEscape(); setTimeout(pressEscape, 150); }
  async function openAddAccount() {
    const o = await openAccountMenu();
    if (!o.ok) return { ok: false, why: o.why };
    const add = await openMore(boxAround(logoutEl()));
    if (!add) { closeMenus(); return { ok: false, why: 'no "Add Account" in Dola\'s account menu' }; }
    realClick(add);
    return { ok: true };
  }
  const bottomLeftTexts = () => {
    const H = innerHeight;
    return [...new Set(q('body *').filter((e) => isVisible(e) && hasText(e) && ![...e.children].some(hasText) &&
      e.getBoundingClientRect().left < 520 && e.getBoundingClientRect().bottom > H - 170).map((e) => norm(e.textContent)))].slice(0, 15);
  };

  // Any "high demand" message showing on the page right now (old or new).
  function highDemandText(S) {
    const res = (S.highDemandPatterns || []).map((x) => new RegExp(x, 'i'));
    return bodyLines().find((l) => l.length < 300 && res.some((r) => r.test(l))) || '';
  }

  // ------------------------------------------------------------------ API
  window.__aivp = {
    version: VERSION,
    ping: () => ({ url: location.href, title: document.title }),
    overlay: (text, ask) => { setOverlay(text, ask); return true; },
    fetchDataURL,

    // ---- ChatGPT
    async cgReady(S, ms) {
      const el = await waitFor(() => firstVisible(S.composer), ms);
      await sleep(800);
      return { ready: !!el, loggedOut: loggedOut(S) };
    },

    // sendWaitMs: how long the Send button may stay greyed out (longer while an attached image uploads)
    async cgSubmit(S, text, sendWaitMs = 10000) {
      const el = firstVisible(S.composer);
      if (!el) throw new Error("ChatGPT's message box wasn't found");
      const before = imgSrcs(S);
      const turns = q(S.assistantMessage).length;
      const textLen = transcriptLen(S);
      if (!(await typeInto(el, text))) throw new Error("Couldn't type into ChatGPT's message box");
      const send = await waitFor(() => { const b = firstVisible(S.sendButton); return isEnabled(b) ? b : null; }, sendWaitMs, 300);
      if (send) realClick(send);
      else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      const sent = await waitFor(() => firstVisible(S.stopButton) || q(S.assistantMessage).length > turns ||
        (firstVisible(S.composer) && norm(textOf(firstVisible(S.composer))) === ''), 15000, 300);
      return { before, turns, textLen, sent: !!sent };
    },

    // Attaches image files to the ChatGPT message box (like clicking + and picking them).
    async cgAttach(S, files, ms) {
      const box = firstVisible(S.composer);
      if (!box) throw new Error("ChatGPT's message box wasn't found");
      const area = box.closest('form') || box.parentElement.parentElement.parentElement || document.body;
      const marks = () => q('img', area).length + q("[aria-label*='remove' i], [data-testid*='attachment' i]", area).length;
      const start = marks();
      const list = () => {
        const dt = new DataTransfer();
        for (const f of files) {
          const blob = dataURLtoBlob(f.dataURL);
          dt.items.add(new File([blob], f.name || 'reference.png', { type: blob.type || 'image/png' }));
        }
        return dt;
      };
      const inputs = q(S.fileInput);
      const input = inputs.find((i) => /image/i.test(i.accept || '') && i.multiple) || inputs.find((i) => !i.accept) ||
        inputs.find((i) => /image/i.test(i.accept || '')) || inputs[0];
      let how = 'none';
      if (input) {
        input.files = list().files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        how = 'file box';
      }
      let shown = await waitFor(() => marks() > start, 8000, 400);
      if (!shown) { // second way: paste the images into the message box
        box.focus();
        box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: list(), bubbles: true, cancelable: true }));
        how = 'paste';
        shown = await waitFor(() => marks() > start, 8000, 400);
      }
      if (!shown) return { attached: false, how };
      // wait while it uploads (a spinner or progress ring on the thumbnail)
      await waitFor(() => !q("[role='progressbar'], circle[stroke-dasharray], [class*='spinner' i], [class*='loading' i]", area).some(isVisible), ms, 500);
      await sleep(800);
      return { attached: true, how };
    },

    // Waits for ChatGPT to finish answering (any answer: text or image).
    // sentAt: when the prompt was sent; textLen: length of the conversation text before it.
    async cgWaitReply(S, turnsBefore, ms, sentAt, textLen) {
      const end = Date.now() + ms;
      let last = null, stable = 0, diag = '';
      while (Date.now() < end) {
        const turns = q(S.assistantMessage);
        const lastTurn = turns[turns.length - 1];
        const text = lastTurn ? norm(lastTurn.innerText) : '';
        const stop = firstVisible(S.stopButton);
        const busy = !!stop || S.busyText.some((t) => text.includes(t));
        const len = transcriptLen(S);
        const newTurn = turns.length > (turnsBefore || 0) && (text || q('img', lastTurn).length);
        const complete = !!(lastTurn && S.replyComplete && lastTurn.closest(S.replyComplete));
        // second way, if ChatGPT's page changes again: the conversation grew and then stopped changing
        const grew = textLen != null && len > textLen + 2 && Date.now() - (sentAt || 0) > 10000;
        const sig = len + '|' + text.length + '|' + (lastTurn ? q('img', lastTurn).length : 0);
        if (!busy && (newTurn || grew)) {
          if (sig === last) {
            stable++;
            if ((newTurn && (complete || stable >= 2)) || stable >= 4) return { status: 'done', reply: text.slice(0, 300) };
          } else { stable = 0; last = sig; }
        } else { stable = 0; last = null; }
        diag = `answers seen ${turns.length} (before ${turnsBefore || 0}), ` +
          (stop ? `"${stop.getAttribute('aria-label') || stop.textContent.trim().slice(0, 30) || 'stop'}" button showing` : 'no stop button') +
          `, conversation text ${textLen == null ? '?' : (len > textLen ? 'grew' : 'unchanged')}`;
        await sleep(1500);
      }
      return { status: 'waiting', diag };
    },

    async cgWaitImage(S, before, sentAt, ms) {
      const seen = new Set(before);
      const end = Date.now() + ms;
      let last = null, stable = 0, idleSince = null;
      while (Date.now() < end) {
        const imgs = q(S.images).filter(notMine(S)).filter((i) => {
          const s = i.currentSrc || i.src;
          return s && !seen.has(s) && i.naturalWidth >= S.minImageWidth;
        });
        const turns = q(S.assistantMessage);
        const lastTurn = turns[turns.length - 1];
        const turnText = lastTurn ? norm(lastTurn.innerText) : '';
        const busy = !!firstVisible(S.stopButton) || S.busyText.some((t) => turnText.includes(t));
        if (imgs.length) {
          idleSince = null;
          const n = imgs[imgs.length - 1];
          const s = n.currentSrc || n.src;
          if (s === last && n.complete && !busy) {
            if (++stable >= 3) return { status: 'done', src: s, w: n.naturalWidth, h: n.naturalHeight };
          } else { stable = 0; last = s; }
        } else if (busy) {
          idleSince = null;
        } else {
          idleSince = idleSince || Date.now();
          if (Date.now() - sentAt > 60000 && turnText.length > 20 && Date.now() - idleSince > S.noImageGraceMs) {
            return { status: 'noresult', reply: turnText.slice(0, 200) };
          }
        }
        await sleep(2500);
      }
      return { status: 'waiting' };
    },

    // ---- Dola
    async dolaReady(S, ms) {
      const el = await waitFor(() => firstVisible(S.editor), ms);
      await sleep(1200);
      return { ready: !!el, loggedOut: loggedOut(S) };
    },

    async dolaPrepare(S, ratio, seconds) {
      const limit = limitShowing(S);
      const video = await waitFor(() => firstVisible(S.createVideo) || firstVisible(S.videoTab) ||
        q('button,[role=button]', firstVisible(S.composer) || document).find((b) => isVisible(b) && /^create videos?$/i.test(controlText(b))), 3500, 100);
      if (!video && !readLength(S)) return { unsupported: true, limit };
      if (video && !readLength(S) && video.getAttribute('aria-selected') !== 'true') realClick(video);
      if (!await waitFor(() => panelButtons(S).length, 4500, 100)) return { unsupported: true, limit };
      const notes = [];
      if (ratio) notes.push(await setRatio(S, ratio));
      const len = await setLength(S, seconds);
      notes.push(len.note);
      pressEscape();
      return { before: q('video').map(videoSrc).filter(Boolean), notes, limit: limit || limitShowing(S),
        length: len.length, target: len.target, verified: len.verified, offered: len.offered };
    },

    // After the image is attached: Dola can reset the length (or ratio) then. Sets it again if so.
    async dolaCheckSettings(S, ratio, seconds) {
      if (ratio) await setRatio(S, ratio);
      const len = await setLength(S, seconds);
      pressEscape();
      return len;
    },

    // Right after Send: did Dola start making the video, or answer with a problem
    // (limit reached, high demand, too many at once, failed)? Watches up to ms.
    async dolaConfirm(S, prompt, before, ms) {
      const seen = new Set(before || []);
      const startRes = (S.startedPatterns || []).map((x) => new RegExp(x, 'i'));
      let end = Date.now() + ms;
      let sign = '';
      for (;;) {
        const problem = findProblem(S, prompt);
        if (problem) return { status: problem.kind, text: problem.text, url: location.href };
        if (loggedOut(S)) return { status: 'loggedout', warning: highDemandText(S), url: location.href };
        if (!sign) {
          const vid = q('video').filter((v) => !v.closest(S.ignoreVideosInside)).map(videoSrc).find((x) => x && !seen.has(x));
          const line = problemLines(prompt).find((l) => l.length < 120 && startRes.some((r) => r.test(l)));
          const bar = q('[role=progressbar]').find(isVisible);
          sign = vid ? 'a video appeared' : line ? `"${line}"` : bar ? 'a progress bar' : '';
          // a limit message can follow the first sign: keep watching a few seconds more
          if (sign) end = Math.min(end, Date.now() + 6000);
        }
        if (Date.now() >= end) break;
        await sleep(1000);
      }
      return { status: sign ? 'started' : 'unknown', sign, url: location.href };
    },

    async dolaUpload(S, dataURL, filename, waitMs) {
      const box = firstVisible(S.composer) || document;
      const editor = firstVisible(S.editor);
      const input = box.querySelector(S.fileInput) || document.querySelector(S.fileInput) ||
        box.querySelector('input[type=file][accept*="image" i]');
      const previews = () => q('img,[data-testid*="attachment"],[data-testid*="file-preview"]', box).filter(isVisible).length;
      const count = previews();
      const blob = dataURLtoBlob(dataURL);
      const dt = new DataTransfer();
      dt.items.add(new File([blob], filename, { type: blob.type || 'image/png' }));
      if (input) {
        input.files = dt.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (editor) {
        editor.focus();
        editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      } else throw new Error("Dola's image upload field wasn't found");
      const ready = await waitFor(() => previews() > count &&
        !q('[role=progressbar],[aria-busy=true],[class*="uploading" i],[class*="spinner" i]', box).some(isVisible), waitMs, 150);
      if (!ready && !input) throw new Error('Dola did not show the pasted image');
      return true;
    },

    async dolaSubmit(S, text, ratio, seconds) {
      const el = firstVisible(S.editor);
      if (!el) throw new Error("Dola's prompt box wasn't found");
      if (!(await typeInto(el, text))) throw new Error("Couldn't type into Dola's prompt box");
      window.__aivpBaseline = new Set(bodyLines());
      const enabled = () => { const b = firstVisible(S.sendButton); return isEnabled(b) ? b : null; };
      if (!await waitFor(enabled, 60000, 200)) return { sent: false, disabled: true, problem: findProblem(S, text), url: location.href };
      // Verify after the image and prompt are both in the composer, while Send is enabled.
      const length = await window.__aivp.dolaCheckSettings(S, ratio, seconds);
      const send = await waitFor(enabled, 3000, 100);
      const actual = readLength(S) ?? length.length;
      if (!length.verified || actual !== length.target) return { sent: false, lengthProblem: true, length, actual };
      if (!send) return { sent: false, disabled: true, problem: findProblem(S, text), url: location.href };
      window.__aivpBaseline = new Set(bodyLines());
      const url = location.href;
      realClick(send);
      const moved = await waitFor(() => location.href !== url || findProblem(S, text) ||
        (firstVisible(S.editor) && norm(textOf(firstVisible(S.editor))) === ''), 10000, 150);
      return { sent: !!moved, problem: findProblem(S, text), url: location.href, length };
    },

    dolaWaitVideo(S, before, ms, prompt) {
      return watchVideo(S, prompt, before, true, ms, false);
    },

    // Coming back to a sent video: is it finished? (page = the address Dola showed after sending)
    async dolaFindVideo(S, prompt, exclude, allowAny, ms) {
      await waitFor(() => document.readyState === 'complete', 10000);
      await sleep(1500); // the page can briefly show a login button while it loads
      return watchVideo(S, prompt, exclude, allowAny, ms, true);
    },

    // Is Dola showing a "high demand" message, or the login button?
    dolaState(S) { return { loggedOut: loggedOut(S), highDemand: highDemandText(S) }; },

    // Opens Dola's login box and clicks "Continue with Google". The tab then goes to Google.
    async dolaStartGoogle(S) {
      const want = (S.googleButtonText || 'Continue with Google').toLowerCase();
      const googleBtn = () => q('button,[role=button],a').find((b) => isVisible(b) && norm(b.textContent).toLowerCase() === want);
      let b = googleBtn(), how = 'login box', why = '';
      if (!b) {
        const login = firstVisible(S.loginButton);
        if (login) realClick(login);
        else {
          // logged in already: Dola's own "Add Account" opens the same login box and keeps the other accounts
          how = 'Add Account';
          const r = await openAddAccount();
          if (!r.ok) why = r.why;
        }
        b = await waitFor(googleBtn, 12000, 300);
      }
      if (!b) return { clicked: false, loggedOut: loggedOut(S), how, why };
      realClick(b);
      return { clicked: true, how };
    },

    // ---- Dola's account menu
    async dolaAccountsMenu(S) {
      const out = { ok: false, current: profileName(), names: [], why: '', seen: [] };
      const o = await openAccountMenu();
      if (!o.ok) { out.why = o.why; out.seen = bottomLeftTexts(); return out; }
      const lo = logoutEl(), root = boxAround(lo);
      out.seen = leafTexts(root).slice(0, 25);
      out.names.push(...namesIn(root));
      const add = await openMore(root);
      if (add) {
        const sub = boxAround(add, lo);
        for (const n of namesIn(sub)) if (!out.names.includes(n)) out.names.push(n);
        out.seen.push('| more:', ...leafTexts(sub).slice(0, 25));
      }
      closeMenus();
      await sleep(300);
      out.ok = out.names.length > 0;
      if (!out.ok) out.why = 'no account names found in the menu';
      return out;
    },
    async dolaSwitchAccount(S, name) {
      const want = norm(name).toLowerCase();
      if (norm(profileName()).toLowerCase() === want) return { clicked: true, already: true };
      const o = await openAccountMenu();
      if (!o.ok) return { clicked: false, menuFailed: true, why: `couldn't open Dola's account menu (${o.why})` };
      const lo = logoutEl(), root = boxAround(lo);
      const find = (r) => (r ? textEls(/./, r).find((e) => norm(e.textContent).toLowerCase() === want) : null);
      let el = find(root);
      if (!el) {
        const add = await openMore(root);
        if (add) el = find(boxAround(add, lo));
      }
      if (!el) { closeMenus(); return { clicked: false, why: "it isn't in Dola's account menu any more" }; }
      realClick(el);
      return { clicked: true };
    },
    dolaOpenAddAccount(S) { return openAddAccount(); },

    // ---- Google's sign-in pages (never types anything: only picks an account or presses Continue)
    googleState(G) {
      const accounts = q(G.account).filter(isVisible).map((e) => ({
        email: (e.getAttribute('data-identifier') || e.getAttribute('data-email') || '').trim().toLowerCase(),
        signedOut: /signed out|sign(ed)? in again/i.test(norm(e.innerText))
      })).filter((a) => a.email.includes('@'));
      const seen = new Set();
      const list = accounts.filter((a) => !seen.has(a.email) && seen.add(a.email));
      const text = norm(document.body ? document.body.innerText : '').slice(0, 1500);
      const heading = norm((q('h1,[role=heading]').find(isVisible) || {}).textContent || '').slice(0, 80);
      const path = location.pathname;
      // Google's security steps: a person has to do these
      const CHECK = /verify (it'?s|that it'?s) you|2-step verification|confirm it'?s you|enter (the )?code|security code|verification code|check your phone|tap yes|not a robot|captcha|type the text you (hear|see)|confirm your recovery|backup code/i;
      const BLOCKED = /couldn'?t sign you in|may not be secure|unusual activity|account (has been |was )?disabled|account (is |has been )?suspended|too many (failed )?attempts|try again later/i;
      let kind = 'other', hurdle = '';
      if (/\/challenge\//i.test(path) || CHECK.test(text)) {
        kind = 'check';
        hurdle = /recaptcha|captcha|not a robot|type the text/i.test(path + ' ' + text) ? 'a CAPTCHA'
          : /\/challenge\/totp/i.test(path) || /authenticator/i.test(text) ? 'a code from an authenticator app'
          : /\/challenge\/(ipp|sms)/i.test(path) || /text message|sms/i.test(text) ? 'a code sent by text message'
          : /\/challenge\/(az|dp|ootp)/i.test(path) || /tap yes|check your phone/i.test(text) ? 'tapping Yes on your phone'
          : /security code/i.test(text) ? "a security code from your phone's Google settings"
          : /\/challenge\/bc/i.test(path) || /backup code/i.test(text) ? 'a backup code'
          : /\/challenge\/(kpe|kpp)/i.test(path) || /recovery/i.test(text) ? 'your recovery email or phone'
          : /\/challenge\/pwd/i.test(path) ? 'the password'
          : /\/challenge\/selection/i.test(path) ? 'choosing a way to verify'
          : 'a security check';
      } else if (BLOCKED.test(text)) kind = 'blocked';
      else if (firstVisible(G.password)) kind = 'password';
      else if (list.length) kind = 'chooser';
      else if (firstVisible(G.email)) kind = 'email';
      else if (q('button,[role=button]').some((b) => isVisible(b) && norm(b.textContent) === G.continueText)) kind = 'continue';
      return { kind, hurdle, heading, accounts: list, url: location.href.split('?')[0], text: text.slice(0, 200) };
    },
    googlePick(G, email) {
      const want = String(email).trim().toLowerCase();
      const el = q(G.account).find((e) => isVisible(e) &&
        (e.getAttribute('data-identifier') || e.getAttribute('data-email') || '').trim().toLowerCase() === want);
      if (!el) return false;
      realClick(el);
      return true;
    },
    googleContinue(G) {
      const b = q('button,[role=button]').find((x) => isVisible(x) && norm(x.textContent) === G.continueText);
      if (!b) return false;
      realClick(b);
      return true;
    },

    // Who is logged in? Makes the same "launch" request Dola's own page makes when it loads
    // (with this tab's cookies), and reads is_login and the user from the answer.
    async dolaWho(S) {
      const out = { ok: false, isLogin: false, sec: '', userId: '', name: '', pageName: '', email: '', how: '', keys: '', loginButton: !!loggedOut(S) };
      // Looks through part of Dola's answer for the first value whose key matches.
      const find = (root, re, good, skip) => {
        let found = '';
        const walk = (o, depth) => {
          if (found || !o || typeof o !== 'object' || depth > 6) return;
          for (const [k, v] of Object.entries(o)) {
            if (found) return;
            if (skip && skip.test(k)) continue;
            // a number too big for JavaScript arrives rounded (…000): useless as an id
            if (typeof v === 'number' && !Number.isSafeInteger(v)) continue;
            if (v != null && typeof v !== 'object' && re.test(k) && good(String(v))) { found = String(v); return; }
          }
          for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object' && !(skip && skip.test(k))) walk(v, depth + 1);
        };
        walk(root, 0);
        return found;
      };
      const keyList = (o, depth = 0, pre = '') => !o || typeof o !== 'object' || depth > 2 ? [] :
        Object.entries(o).flatMap(([k, v]) => [pre + k, ...(v && typeof v === 'object' && !Array.isArray(v) ? keyList(v, depth + 1, pre + k + '.') : [])]);
      try {
        const seen = performance.getEntriesByType('resource').map((x) => x.name).find((n) => n.includes('/alice/user/launch'));
        const url = seen || `${location.origin}/alice/user/launch?aid=495671&device_platform=web&web_platform=browser&samantha_web=1&use-olympus-account=1&language=en`;
        const res = await fetch(url, {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/json', 'agw-js-conv': 'str' },
          body: JSON.stringify({ select: { launch_config: true, assistant_bot_info: true, landing_config: true, user_info: true } })
        });
        const j = await res.json();
        const d = j && j.data;
        if (!d || (j.code !== 0 && j.code !== undefined)) { out.how = `answer ${res.status} code ${j && j.code}`; return out; }
        const ui = d.user_info || {};
        out.ok = true;
        out.how = 'asked Dola';
        out.isLogin = String((d.extra || {}).is_login) === '1' || d.is_login === true || String(ui.is_login) === '1';
        // Dola's account service (the login system it's built on) names the logged-in account.
        let info = null;
        try {
          const r2 = await fetch(`${location.origin}/passport/account/info/v2/?aid=495671`, { credentials: 'include', headers: { 'agw-js-conv': 'str' } });
          info = await r2.json();
        } catch { info = null; }
        const infoOk = !!(info && info.message === 'success' && info.data);
        if (infoOk) out.isLogin = true;
        out.how += infoOk ? ' + account info' : info && info.data ? ` (account info: ${info.data.name || info.data.error_code || 'no'})` : '';
        if (out.isLogin) {
          // The user's part of the answer first, then the rest (but never the bot's or page settings).
          const notBot = /bot|config|landing|assistant|creator_info|author/i;
          // only places that describe the user: an id found elsewhere could be the same for everyone
          const places = [infoOk ? info.data : null, ui, d.user, d.account, { sec_user_id: d.sec_user_id }];
          const look = (re, good) => { for (const p of places) { const v = p && find(p, re, good, notBot); if (v) return v; } return ''; };
          const idish = (v) => /^\d{5,}$/.test(v) && !/^0+$/.test(v);
          out.sec = look(/^sec_?(user_?)?u?id(_str)?$/i, (v) => v.length > 10);
          out.userId = look(/^(user_?id(_?str)?|uid(_?str)?|id_?str|odin_?user_?id|passport_?uid)$/i, idish);
          out.name = look(/^(nick_?name|screen_?name|display_?name|user_?name|name)$/i, (v) => v.trim().length > 0 && v.length < 80 && v !== 'account_info_error');
          out.email = look(/e_?mail/i, (v) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v));
          out.pageName = profileName(); // the name on the account button at the bottom of the sidebar
          if (!out.sec && !out.userId) {
            out.keys = (infoOk ? keyList(info.data).map((k) => 'info.' + k) : []).concat(keyList(d.user_info || {}).map((k) => 'user_info.' + k),
              Object.keys(d.extra || {}).map((k) => 'extra.' + k)).slice(0, 60).join(',');
          }
        }
      } catch (e) { out.how = 'error: ' + e.message; }
      return out;
    },

    // Best guess at the credit balance Dola shows (null when it can't find one).
    dolaCredits(S) {
      const num = (t) => { const m = t.match(/(\d[\d,]*)/); return m ? Number(m[1].replace(/,/g, '')) : null; };
      for (const el of q(S.creditHints).filter(isVisible)) {
        const t = norm(el.textContent);
        if (t && t.length <= 40 && num(t) !== null) return { balance: num(t), raw: t };
      }
      const re = /(?:(\d[\d,]*)\s*(?:credits?|points?)\b(?!\s*(?:per|each|\/))|\b(?:credits?|points?)\s*(?:left|remaining|balance)?\s*[:：]\s*(\d[\d,]*))/i;
      for (const el of q('button, span, div, p')) {
        if (el.children.length > 3 || !isVisible(el)) continue;
        const t = norm(el.textContent);
        if (!t || t.length > 40) continue;
        const m = t.match(re);
        if (m) return { balance: Number((m[1] || m[2]).replace(/,/g, '')), raw: t };
      }
      return { balance: null, raw: '' };
    },

    async dolaClickDownload(S, src, prompt) {
      const anchor = promptAnchor(S, prompt);
      const v = q('video').findLast((x) => !x.closest(S.ignoreVideosInside) && (!src || videoSrc(x) === src));
      if (v) {
        v.scrollIntoView({ block: 'center' });
        for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
          v.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { bubbles: true }));
        }
      }
      const b = await waitFor(() => {
        for (let el = v?.parentElement, depth = 0; el && el !== document.body && depth < 7; el = el.parentElement, depth++) {
          if (el.querySelectorAll('video').length > 1) break;
          const button = downloadControl(S, el, anchor);
          if (button) return button;
        }
        return downloadControl(S, document, anchor, true);
      }, 1200, 100);
      if (b) realClick(b);
      return { clicked: !!b };
    },

    // ---- used by the self-test only
    async typeOnly(sel, text) {
      const el = firstVisible(sel);
      return el ? typeInto(el, text) : false;
    }
  };
})();
