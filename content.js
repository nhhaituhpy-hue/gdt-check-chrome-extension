// GDT Check content script for https://tracuunnt.gdt.gov.vn/tcnnt/mstdn.jsp
// Shows a local CAPTCHA suggestion when the user clicks the confirmation input
// after entering a tax code, fills it only on explicit confirmation, and
// re-fills a fresh CAPTCHA automatically while GDT has not returned a result.
(() => {
  "use strict";

  const SUBMIT_FLAG = "gdtCheckSubmitted";
  const RESULT_TEXT = /BẢNG THÔNG TIN TRA CỨU|Không tìm thấy người nộp thuế/i;
  const WRONG_CAPTCHA_TEXT = /Vui lòng nhập đúng mã xác nhận/i;
  const MST_PATTERN = /^\d{10,13}(-\d{3})?$/;
  const OCR_TIMEOUT_MS = 45000;

  const mstInput = () => document.querySelector('input[name="mst"]');
  const captchaInput = () => document.querySelector("#captcha") || document.querySelector('input[name="captcha"]');
  const captchaImage = () => document.querySelector('img[src*="captcha"]');
  const lookupForm = () => {
    const input = captchaInput();
    return document.querySelector('form[name="myform"]') || (input && input.closest("form")) || null;
  };
  const isLookupPage = () => Boolean(mstInput() && captchaInput() && captchaImage());

  function markSubmitted() {
    try {
      sessionStorage.setItem(SUBMIT_FLAG, "1");
    } catch {
      /* sessionStorage can be unavailable in hardened contexts; ignore. */
    }
  }

  function wasSubmitted() {
    try {
      return sessionStorage.getItem(SUBMIT_FLAG) === "1";
    } catch {
      return false;
    }
  }

  function clearSubmitted() {
    try {
      sessionStorage.removeItem(SUBMIT_FLAG);
    } catch {
      /* ignore */
    }
  }

  function pageText() {
    return document.body ? document.body.innerText || "" : "";
  }

  function hasResult() {
    return RESULT_TEXT.test(pageText());
  }

  function hasWrongCaptcha() {
    return WRONG_CAPTCHA_TEXT.test(pageText());
  }

  function mstState() {
    const input = mstInput();
    const value = input ? input.value.trim() : "";
    if (!value) return { ok: false, reason: "empty" };
    if (!MST_PATTERN.test(value)) return { ok: false, reason: "invalid" };
    return { ok: true, value };
  }

  function setInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // ---------------------------------------------------------------------------
  // OCR bridge: hidden extension iframe -> Tesseract worker (bundled locally)
  // ---------------------------------------------------------------------------
  let ocrFrame = null;
  let ocrReadyPromise = null;
  let ocrReadyResolve = null;
  const pendingJobs = new Map();
  let jobSequence = 0;

  function ensureOcrFrame() {
    if (ocrReadyPromise) return ocrReadyPromise;
    ocrReadyPromise = new Promise((resolve, reject) => {
      const frame = document.createElement("iframe");
      frame.id = "gdt-check-ocr-frame";
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.style.cssText = "position:fixed;left:-20px;top:-20px;width:1px;height:1px;opacity:0;pointer-events:none;border:0;";
      frame.src = chrome.runtime.getURL("ocr.html");
      const timer = setTimeout(() => reject(new Error("OCR frame timeout")), 15000);
      ocrReadyResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      ocrFrame = frame;
      (document.body || document.documentElement).appendChild(frame);
    }).catch((error) => {
      ocrReadyPromise = null;
      throw error;
    });
    return ocrReadyPromise;
  }

  window.addEventListener("message", (event) => {
    if (!ocrFrame || event.source !== ocrFrame.contentWindow) return;
    const data = event.data;
    if (!data || data.source !== "gdt-check-ocr") return;
    if (data.type === "ready") {
      if (ocrReadyResolve) ocrReadyResolve();
      return;
    }
    const job = pendingJobs.get(data.id);
    if (!job) return;
    if (data.type === "progress") {
      if (job.onProgress) job.onProgress(data.progress || 0);
      return;
    }
    pendingJobs.delete(data.id);
    clearTimeout(job.timer);
    if (data.type === "result" && typeof data.text === "string") job.resolve(data.text);
    else job.reject(new Error(data.error || "OCR failed"));
  });

  async function recognizeCaptcha(dataUrl, onProgress) {
    await ensureOcrFrame();
    const id = ++jobSequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingJobs.delete(id);
        reject(new Error("OCR timeout"));
      }, OCR_TIMEOUT_MS);
      pendingJobs.set(id, { resolve, reject, timer, onProgress });
      ocrFrame.contentWindow.postMessage({ source: "gdt-check-content", type: "recognize", id, dataUrl }, "*");
    });
  }

  // ---------------------------------------------------------------------------
  // CAPTCHA image capture
  // ---------------------------------------------------------------------------
  function waitForImage(image) {
    if (image.complete && image.naturalWidth > 0) return Promise.resolve(image);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        image.removeEventListener("load", onLoad);
        image.removeEventListener("error", onError);
        clearTimeout(timer);
      };
      const onLoad = () => {
        cleanup();
        if (image.naturalWidth > 0) resolve(image);
        else reject(new Error("Ảnh CAPTCHA rỗng."));
      };
      const onError = () => {
        cleanup();
        reject(new Error("Không tải được ảnh CAPTCHA."));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Hết thời gian tải ảnh CAPTCHA."));
      }, 8000);
      image.addEventListener("load", onLoad);
      image.addEventListener("error", onError);
    });
  }

  function captureImageDataUrl(image) {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  }

  // ---------------------------------------------------------------------------
  // Suggestion card (shadow DOM so the legacy GDT stylesheet cannot touch it)
  // ---------------------------------------------------------------------------
  const LOGO_URL = chrome.runtime.getURL("icons/icon48.png");
  let ui = null;
  let ignoreActivate = false;

  function ensureUI() {
    if (ui) return ui;
    const host = document.createElement("div");
    host.id = "gdt-check-extension-root";
    host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .card {
          position: fixed; z-index: 2147483647; box-sizing: border-box;
          width: 300px; max-width: calc(100vw - 24px);
          background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px;
          box-shadow: 0 12px 32px rgba(15, 23, 42, .16), 0 2px 6px rgba(15, 23, 42, .08);
          font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
          color: #0f172a; padding: 12px 14px; font-size: 13px; line-height: 1.4;
          animation: gdt-in .18s cubic-bezier(.22, 1, .36, 1);
        }
        .card[hidden] { display: none; }
        @keyframes gdt-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
        .head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
        .logo { width: 18px; height: 18px; border-radius: 4px; display: block; }
        .brand { font-weight: 600; font-size: 12px; color: #475569; letter-spacing: .01em; }
        .status { margin-left: auto; font-size: 11px; color: #94a3b8; white-space: nowrap; }
        .row { display: flex; align-items: center; gap: 10px; }
        .code {
          font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-weight: 600; font-size: 20px; letter-spacing: .14em; color: #0f172a;
          background: #f1f5f9; border-radius: 8px; padding: 2px 10px;
        }
        .fill {
          margin-left: auto; border: 0; border-radius: 8px; background: #1e3a8a; color: #ffffff;
          font: inherit; font-weight: 600; font-size: 12px; padding: 7px 12px; cursor: pointer;
        }
        .fill:hover { background: #1d4ed8; }
        .fill:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }
        .msg { color: #475569; font-size: 12px; margin-top: 8px; }
        .msg:first-child { margin-top: 0; }
        .progress { height: 3px; background: #e2e8f0; border-radius: 99px; overflow: hidden; margin-top: 8px; }
        .progress[hidden] { display: none; }
        .progress > i { display: block; height: 100%; width: 0; background: #1e3a8a; transition: width .2s ease; }
      </style>
      <div class="card" hidden role="dialog" aria-live="polite">
        <div class="head">
          <img class="logo" src="${LOGO_URL}" alt="">
          <span class="brand">GDT Check</span>
          <span class="status"></span>
        </div>
        <div class="content"></div>
        <div class="progress" hidden><i></i></div>
      </div>`;
    document.documentElement.appendChild(host);

    const card = shadow.querySelector(".card");
    const status = shadow.querySelector(".status");
    const content = shadow.querySelector(".content");
    const progress = shadow.querySelector(".progress");
    const progressBar = progress.querySelector("i");

    document.addEventListener("mousedown", (event) => {
      if (!card.hidden && !event.composedPath().includes(host)) hideCard();
    }, true);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !card.hidden) hideCard();
    }, true);
    window.addEventListener("resize", positionCard);
    window.addEventListener("scroll", positionCard, true);

    ui = { host, shadow, card, status, content, progress, progressBar };
    return ui;
  }

  function positionCard() {
    if (!ui || ui.card.hidden) return;
    const anchor = captchaInput() || captchaImage();
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const cardWidth = ui.card.offsetWidth || 300;
    const cardHeight = ui.card.offsetHeight || 90;
    const margin = 12;
    const form = lookupForm();
    const formRect = form ? form.getBoundingClientRect() : null;

    let left;
    let top;
    if (formRect && formRect.width >= cardWidth + 140 && formRect.right <= window.innerWidth - 4 && formRect.left >= 0) {
      // Desktop: dock inside the form panel's empty right side, level with the
      // CAPTCHA row, so neither controls nor the footer text are covered.
      left = Math.min(formRect.right - cardWidth - 12, window.innerWidth - cardWidth - margin);
      left = Math.max(margin, left);
      const desiredTop = rect.top - 6;
      const maxTop = formRect.bottom - cardHeight - 8;
      top = Math.min(Math.max(desiredTop, formRect.top + 8), Math.max(formRect.top + 8, maxTop));
    } else {
      // Narrow layouts: sit below the whole lookup form, or above it when the
      // viewport has no room below.
      left = Math.min(Math.max(margin, rect.left), window.innerWidth - cardWidth - margin);
      const below = (formRect ? formRect.bottom : rect.bottom) + 10;
      top = below + cardHeight <= window.innerHeight - margin
        ? below
        : Math.max(margin, (formRect ? formRect.top : rect.top) - cardHeight - 10);
    }
    ui.card.style.left = `${Math.round(left)}px`;
    ui.card.style.top = `${Math.round(top)}px`;
  }

  function hideCard() {
    if (ui) ui.card.hidden = true;
  }

  function render(statusText, nodes, progressValue) {
    const u = ensureUI();
    u.status.textContent = statusText || "";
    u.content.replaceChildren(...nodes);
    if (typeof progressValue === "number") {
      u.progress.hidden = false;
      u.progressBar.style.width = `${Math.round(Math.max(0, Math.min(1, progressValue)) * 100)}%`;
    } else {
      u.progress.hidden = true;
      u.progressBar.style.width = "0%";
    }
    u.card.hidden = false;
    positionCard();
  }

  function messageNode(text) {
    const node = document.createElement("div");
    node.className = "msg";
    node.textContent = text;
    return node;
  }

  function renderHint(text) {
    render("GDT Check", [messageNode(text)], null);
  }

  function renderLoading(statusText) {
    render(statusText, [messageNode("Đang nhận diện hoàn toàn trên máy…")], 0);
  }

  function renderError(text) {
    render("Không đọc được mã", [messageNode(text)], null);
  }

  function renderSuggestion(code) {
    const row = document.createElement("div");
    row.className = "row";
    const codeNode = document.createElement("span");
    codeNode.className = "code";
    codeNode.textContent = code;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "fill";
    button.textContent = "Điền mã";
    button.addEventListener("click", () => fillCaptcha(code));
    row.append(codeNode, button);
    render("Gợi ý mã xác nhận", [row], null);
  }

  function renderFilled(code) {
    const row = document.createElement("div");
    row.className = "row";
    const codeNode = document.createElement("span");
    codeNode.className = "code";
    codeNode.textContent = code;
    row.append(codeNode);
    render("Đã điền mã", [row, messageNode("Bấm Tra cứu để kiểm tra.")], null);
  }

  function renderAutoFilled(code) {
    const row = document.createElement("div");
    row.className = "row";
    const codeNode = document.createElement("span");
    codeNode.className = "code";
    codeNode.textContent = code;
    row.append(codeNode);
    render("Đã tự động điền mã mới", [row, messageNode("Cục Thuế chưa trả kết quả — bấm Tra cứu để thử lại.")], null);
  }

  function fillCaptcha(code) {
    const input = captchaInput();
    if (!input) return;
    ignoreActivate = true;
    try {
      setInputValue(input, code);
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(code.length, code.length);
      } catch {
        /* ignore */
      }
    } finally {
      ignoreActivate = false;
    }
    renderFilled(code);
  }

  // ---------------------------------------------------------------------------
  // Recognition flow
  // ---------------------------------------------------------------------------
  let cachedImage = "";
  let cachedText = "";
  let activeJob = null;
  let autoRefillStarted = false;

  async function processImage(image, kind) {
    const jobId = ++jobSequence;
    activeJob = { id: jobId, kind, startedAt: Date.now() };
    const startInput = captchaInput();
    const initialValue = startInput ? startInput.value.trim() : "";
    const fromUs = Boolean(initialValue) && initialValue === cachedText;
    renderLoading(kind === "auto" ? "Đang đọc mã xác nhận mới…" : "Đang đọc mã xác nhận…");

    // First click fills straight away; if the user already typed their own
    // code, keep it and only show the suggestion button instead of overwriting.
    const deliver = (code) => {
      const input = captchaInput();
      if (!input) return;
      const current = input.value.trim();
      if (current === code) {
        renderFilled(code);
        return;
      }
      const untouched = fromUs ? current === initialValue : initialValue === "" && current === "";
      if (untouched) fillCaptcha(code);
      else renderSuggestion(code);
    };

    let dataUrl;
    try {
      await waitForImage(image);
      dataUrl = captureImageDataUrl(image);
    } catch (error) {
      if (activeJob && activeJob.id === jobId) activeJob = null;
      renderError("Chưa tải được ảnh mã xác nhận. Vui lòng thử lại sau giây lát.");
      return;
    }
    if (dataUrl === cachedImage && cachedText) {
      if (activeJob && activeJob.id === jobId) activeJob = null;
      if (kind === "auto") autoFill(cachedText);
      else deliver(cachedText);
      return;
    }
    try {
      const text = await recognizeCaptcha(dataUrl, (progress) => {
        if (activeJob && activeJob.id === jobId) {
          const u = ensureUI();
          u.progressBar.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
        }
      });
      if (!activeJob || activeJob.id !== jobId) return;
      activeJob = null;
      cachedImage = dataUrl;
      cachedText = text;
      if (kind === "auto") autoFill(text);
      else deliver(text);
    } catch (error) {
      if (!activeJob || activeJob.id !== jobId) return;
      activeJob = null;
      renderError(
        kind === "auto"
          ? "Không đọc được mã xác nhận mới. Bạn có thể nhập tay hoặc tải lại trang."
          : "Không đọc được mã xác nhận. Bạn có thể nhập tay hoặc tải lại trang để lấy mã mới.",
      );
    }
  }

  function autoFill(code) {
    const input = captchaInput();
    if (!input) return;
    ignoreActivate = true;
    try {
      setInputValue(input, code);
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(code.length, code.length);
      } catch {
        /* ignore */
      }
    } finally {
      ignoreActivate = false;
    }
    renderAutoFilled(code);
  }

  function onCaptchaActivate() {
    if (ignoreActivate) return;
    if (!isLookupPage()) return;
    if (activeJob && activeJob.kind === "suggest") return;
    const mst = mstState();
    if (!mst.ok) {
      renderHint(
        mst.reason === "empty"
          ? "Nhập mã số thuế trước, sau đó bấm vào ô mã xác nhận để nhận gợi ý."
          : "Mã số thuế chưa đúng định dạng (10–13 chữ số).",
      );
      return;
    }
    const image = captchaImage();
    if (!image) {
      renderHint("Không tìm thấy ảnh mã xác nhận trên trang.");
      return;
    }
    processImage(image, "suggest");
  }

  function maybeAutoRefill() {
    if (autoRefillStarted) return;
    if (!isLookupPage() || !hasWrongCaptcha() || !wasSubmitted()) return;
    autoRefillStarted = true;
    const mst = mstState();
    if (!mst.ok) return;
    const image = captchaImage();
    if (!image) return;
    processImage(image, "auto");
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------
  document.addEventListener("focusin", (event) => {
    const input = captchaInput();
    if (input && event.target === input) onCaptchaActivate();
  }, true);

  document.addEventListener("click", (event) => {
    const input = captchaInput();
    if (input && (event.target === input || input.contains(event.target))) onCaptchaActivate();
  }, true);

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const submit = target.closest('input.subBtn, .subBtn, input[type="submit"], button[type="submit"], input[type="button"][onclick]');
    if (!submit) return;
    const form = lookupForm();
    if (form && form.contains(submit)) markSubmitted();
  }, true);

  document.addEventListener("submit", (event) => {
    const form = lookupForm();
    if (form && event.target === form) markSubmitted();
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const target = event.target instanceof Element ? event.target : null;
    const form = lookupForm();
    if (target && form && target.matches("input") && form.contains(target)) markSubmitted();
  }, true);

  function prewarmOcr() {
    ensureOcrFrame().then(() => {
      if (ocrFrame && ocrFrame.contentWindow) {
        ocrFrame.contentWindow.postMessage({ source: "gdt-check-content", type: "warm" }, "*");
      }
    }).catch(() => {});
  }

  function init() {
    if (!isLookupPage()) return;
    if (hasResult()) {
      clearSubmitted();
      return;
    }
    maybeAutoRefill();
    // Warm the OCR worker while the user types the tax code so the first
    // click on the CAPTCHA field only pays for recognition, not WASM init.
    setTimeout(prewarmOcr, 300);
  }

  init();
})();
