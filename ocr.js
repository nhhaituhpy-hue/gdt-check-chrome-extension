// Local CAPTCHA recognizer for the GDT taxpayer lookup page.
// Runs inside a hidden extension iframe (chrome-extension:// origin) so the
// ONNX Runtime / Tesseract workers and WASM are not subject to the page CSP.
// Primary engine: small CRNN (ONNX, ~40ms). Fallback: Tesseract legacy 5-pass.
(() => {
  "use strict";

  const CAPTCHA_CHARACTER_WHITELIST = "abcdefghijklmnopqrstuvwxyz0123456789";
  const CAPTCHA_LENGTH = 5;
  const CAPTCHA_IMAGE_SCALE = 4;
  const CAPTCHA_IMAGE_BORDER = 12;
  const CAPTCHA_CROP_PADDING = 2;
  const CAPTCHA_FOREGROUND_CUTOFF = 245;
  const CAPTCHA_THIN_THRESHOLD_OFFSET = -18;

  const MODEL_CHARSET = "abcdefghijklmnopqrstuvwxyz0123456789";
  const MODEL_HEIGHT = 40;
  const MODEL_WIDTH = 160;
  const MODEL_MIN_CONFIDENCE = 0.5;

  let workerPromise = null;
  let modelPromise = null;
  let queue = Promise.resolve();
  let currentId = null;
  let passIndex = -1;

  function post(message) {
    parent.postMessage({ source: "gdt-check-ocr", ...message }, "*");
  }

  // ---------------------------------------------------------------------------
  // Shared image loading
  // ---------------------------------------------------------------------------
  function loadImage(source) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Không thể đọc ảnh CAPTCHA."));
      image.src = source;
    });
  }

  // ---------------------------------------------------------------------------
  // Primary engine: CRNN on ONNX Runtime Web (WASM)
  // ---------------------------------------------------------------------------
  function getModel() {
    if (!modelPromise) {
      ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/ort/");
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      modelPromise = ort.InferenceSession.create(
        chrome.runtime.getURL("vendor/model/captcha_crnn.onnx"),
        { executionProviders: ["wasm"] },
      ).catch((error) => {
        modelPromise = null;
        throw error;
      });
    }
    return modelPromise;
  }

  async function prepareModelInput(dataUrl) {
    const image = await loadImage(dataUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) throw new Error("Ảnh CAPTCHA không có kích thước hợp lệ.");

    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    const sourceContext = source.getContext("2d", { willReadFrequently: true });
    sourceContext.fillStyle = "#fff";
    sourceContext.fillRect(0, 0, width, height);
    sourceContext.drawImage(image, 0, 0, width, height);
    const pixels = sourceContext.getImageData(0, 0, width, height).data;

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const luminance = pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114;
        if (luminance >= CAPTCHA_FOREGROUND_CUTOFF) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) {
      minX = 0;
      minY = 0;
      maxX = width - 1;
      maxY = height - 1;
    }
    minX = Math.max(0, minX - CAPTCHA_CROP_PADDING);
    minY = Math.max(0, minY - CAPTCHA_CROP_PADDING);
    maxX = Math.min(width - 1, maxX + CAPTCHA_CROP_PADDING);
    maxY = Math.min(height - 1, maxY + CAPTCHA_CROP_PADDING);
    const cropWidth = maxX - minX + 1;
    const cropHeight = maxY - minY + 1;

    let targetWidth = Math.round((cropWidth * MODEL_HEIGHT) / cropHeight);
    if (targetWidth > MODEL_WIDTH - 8) targetWidth = MODEL_WIDTH - 8;
    if (targetWidth < 1) targetWidth = 1;

    const output = document.createElement("canvas");
    output.width = MODEL_WIDTH;
    output.height = MODEL_HEIGHT;
    const outputContext = output.getContext("2d", { willReadFrequently: true });
    outputContext.fillStyle = "#fff";
    outputContext.fillRect(0, 0, MODEL_WIDTH, MODEL_HEIGHT);
    outputContext.imageSmoothingEnabled = true;
    outputContext.drawImage(source, minX, minY, cropWidth, cropHeight, 4, 0, targetWidth, MODEL_HEIGHT);

    const out = outputContext.getImageData(0, 0, MODEL_WIDTH, MODEL_HEIGHT).data;
    const tensor = new Float32Array(MODEL_HEIGHT * MODEL_WIDTH);
    for (let i = 0, p = 0; i < out.length; i += 4, p++) {
      const gray = out[i] * 0.299 + out[i + 1] * 0.587 + out[i + 2] * 0.114;
      tensor[p] = (255 - gray) / 255;
    }
    return tensor;
  }

  function decodeModelOutput(data, dims) {
    const timesteps = dims[0];
    const classes = dims[dims.length - 1];
    const chars = [];
    const confidences = [];
    let previous = 0;
    for (let t = 0; t < timesteps; t++) {
      const base = t * classes;
      let maxLogit = -Infinity;
      for (let c = 0; c < classes; c++) {
        if (data[base + c] > maxLogit) maxLogit = data[base + c];
      }
      let sum = 0;
      for (let c = 0; c < classes; c++) sum += Math.exp(data[base + c] - maxLogit);
      let bestClass = 0;
      let bestProb = -1;
      for (let c = 0; c < classes; c++) {
        const prob = Math.exp(data[base + c] - maxLogit) / sum;
        if (prob > bestProb) {
          bestProb = prob;
          bestClass = c;
        }
      }
      if (bestClass !== previous && bestClass !== 0) {
        chars.push(MODEL_CHARSET[bestClass - 1]);
        confidences.push(bestProb);
      }
      previous = bestClass;
    }
    const text = chars.join("");
    const confidence = confidences.length
      ? confidences.reduce((a, b) => a + b, 0) / confidences.length
      : 0;
    return { text, confidence };
  }

  async function recognizeWithModel(dataUrl) {
    const [session, input] = await Promise.all([getModel(), prepareModelInput(dataUrl)]);
    const outputs = await session.run({
      input: new ort.Tensor("float32", input, [1, 1, MODEL_HEIGHT, MODEL_WIDTH]),
    });
    const logits = outputs.logits;
    return decodeModelOutput(logits.data, logits.dims);
  }

  // ---------------------------------------------------------------------------
  // Fallback engine: Tesseract legacy 5-pass ensemble
  // ---------------------------------------------------------------------------
  function captchaThreshold(histogram) {
    let total = 0;
    let sum = 0;
    for (let value = 0; value < 256; value++) {
      total += histogram[value];
      sum += value * histogram[value];
    }
    let background = 0;
    let backgroundSum = 0;
    let bestVariance = -1;
    let threshold = 127;
    for (let value = 0; value < 255; value++) {
      background += histogram[value];
      backgroundSum += value * histogram[value];
      const foreground = total - background;
      if (!background || !foreground) continue;
      const difference = backgroundSum / background - (sum - backgroundSum) / foreground;
      const variance = background * foreground * difference * difference;
      if (variance > bestVariance) {
        bestVariance = variance;
        threshold = value;
      }
    }
    return threshold;
  }

  function captchaForegroundBounds(data, width, height) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y * width + x) * 4;
        const luminance = data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114;
        if (luminance >= CAPTCHA_FOREGROUND_CUTOFF) continue;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
    if (maxX < minX || maxY < minY) return { x: 0, y: 0, width, height };
    minX = Math.max(0, minX - CAPTCHA_CROP_PADDING);
    minY = Math.max(0, minY - CAPTCHA_CROP_PADDING);
    maxX = Math.min(width - 1, maxX + CAPTCHA_CROP_PADDING);
    maxY = Math.min(height - 1, maxY + CAPTCHA_CROP_PADDING);
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  function erodeCaptchaForeground(data, width, height) {
    const output = new Uint8ClampedArray(data.length);
    output.fill(255);
    const isBlack = (x, y) => data[(y * width + x) * 4] < 128;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const black = isBlack(x, y) && isBlack(x - 1, y) && isBlack(x + 1, y)
          && isBlack(x, y - 1) && isBlack(x, y + 1);
        const index = (y * width + x) * 4;
        output[index] = black ? 0 : 255;
        output[index + 1] = output[index];
        output[index + 2] = output[index];
        output[index + 3] = 255;
      }
    }
    return output;
  }

  function prepareCaptchaImages(image) {
    const sourceWidth = image.naturalWidth || image.width;
    const sourceHeight = image.naturalHeight || image.height;
    if (!sourceWidth || !sourceHeight) throw new Error("Ảnh CAPTCHA không có kích thước hợp lệ.");

    const sourceCanvas = document.createElement("canvas");
    sourceCanvas.width = sourceWidth;
    sourceCanvas.height = sourceHeight;
    const sourceContext = sourceCanvas.getContext("2d", { willReadFrequently: true });
    sourceContext.fillStyle = "#fff";
    sourceContext.fillRect(0, 0, sourceWidth, sourceHeight);
    sourceContext.drawImage(image, 0, 0, sourceWidth, sourceHeight);
    const bounds = captchaForegroundBounds(
      sourceContext.getImageData(0, 0, sourceWidth, sourceHeight).data,
      sourceWidth,
      sourceHeight,
    );

    const canvas = document.createElement("canvas");
    canvas.width = bounds.width * CAPTCHA_IMAGE_SCALE + CAPTCHA_IMAGE_BORDER * 2;
    canvas.height = bounds.height * CAPTCHA_IMAGE_SCALE + CAPTCHA_IMAGE_BORDER * 2;
    const context = canvas.getContext("2d", { willReadFrequently: true });

    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = false;
    context.drawImage(
      sourceCanvas,
      bounds.x,
      bounds.y,
      bounds.width,
      bounds.height,
      CAPTCHA_IMAGE_BORDER,
      CAPTCHA_IMAGE_BORDER,
      bounds.width * CAPTCHA_IMAGE_SCALE,
      bounds.height * CAPTCHA_IMAGE_SCALE,
    );

    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const histogram = new Uint32Array(256);
    for (let index = 0; index < pixels.data.length; index += 4) {
      const luminance = Math.round(
        pixels.data[index] * 0.299 + pixels.data[index + 1] * 0.587 + pixels.data[index + 2] * 0.114,
      );
      histogram[luminance]++;
      pixels.data[index] = luminance;
      pixels.data[index + 1] = luminance;
      pixels.data[index + 2] = luminance;
    }
    context.putImageData(pixels, 0, 0);
    const threshold = captchaThreshold(histogram);

    const makeBinaryCanvas = (binaryThreshold, erode = false) => {
      const binary = document.createElement("canvas");
      binary.width = canvas.width;
      binary.height = canvas.height;
      const binaryContext = binary.getContext("2d");
      const binaryPixels = binaryContext.createImageData(canvas.width, canvas.height);
      for (let index = 0; index < pixels.data.length; index += 4) {
        const value = pixels.data[index] <= binaryThreshold ? 0 : 255;
        binaryPixels.data[index] = value;
        binaryPixels.data[index + 1] = value;
        binaryPixels.data[index + 2] = value;
        binaryPixels.data[index + 3] = 255;
      }
      if (erode) binaryPixels.data.set(erodeCaptchaForeground(binaryPixels.data, canvas.width, canvas.height));
      binaryContext.putImageData(binaryPixels, 0, 0);
      return binary;
    };

    return {
      grayscale: canvas,
      binary: makeBinaryCanvas(threshold),
      thinThreshold: makeBinaryCanvas(Math.max(0, threshold + CAPTCHA_THIN_THRESHOLD_OFFSET)),
      eroded: makeBinaryCanvas(threshold, true),
    };
  }

  function normalizeCaptchaText(value) {
    const text = String(value || "").normalize("NFKC").replace(/\s/g, "").toLowerCase();
    return text.length === CAPTCHA_LENGTH && /^[a-z0-9]+$/.test(text) ? text : "";
  }

  function selectCaptchaText(results) {
    const candidates = new Map();
    for (const result of results) {
      const text = normalizeCaptchaText(result.text);
      if (!text || !Number.isFinite(result.confidence)) continue;
      // The eroded pass removes thin stroke noise (l/4, c/0, m/rr) and was the
      // most reliable single variant in local samples, so weight it double.
      const weight = result.variant === "eroded" ? 2 : 1;
      const candidate = candidates.get(text) || { total: 0, count: 0 };
      candidate.total += Math.max(0, Math.min(100, result.confidence)) * weight;
      candidate.count += weight;
      candidates.set(text, candidate);
    }
    let selected = "";
    let bestScore = -1;
    for (const [text, candidate] of candidates) {
      const score = candidate.total / candidate.count + Math.min(10, (candidate.count - 1) * 5);
      if (score > bestScore) {
        selected = text;
        bestScore = score;
      }
    }
    return selected;
  }

  function getWorker() {
    if (!workerPromise) {
      workerPromise = Tesseract.createWorker(
        "eng",
        Tesseract.OEM.TESSERACT_ONLY,
        {
          workerPath: chrome.runtime.getURL("vendor/worker.min.js"),
          corePath: chrome.runtime.getURL("vendor/tesseract-core-simd.wasm.js"),
          langPath: chrome.runtime.getURL("vendor/tessdata"),
          workerBlobURL: false,
          legacyCore: true,
          legacyLang: true,
          gzip: true,
          cachePath: "gdt-check-captcha-v1",
          logger: (message) => {
            if (currentId == null) return;
            const fraction = Number.isFinite(message.progress) ? Math.max(0, Math.min(1, message.progress)) : 0;
            const progress = passIndex < 0 ? fraction * 0.2 : 0.2 + ((passIndex + fraction) / 5) * 0.78;
            post({ type: "progress", id: currentId, progress });
          },
        },
        {
          load_system_dawg: "0",
          load_freq_dawg: "0",
          load_punc_dawg: "0",
          load_number_dawg: "0",
          load_unambig_dawg: "0",
          load_bigram_dawg: "0",
        },
      ).then(async (worker) => {
        await worker.setParameters({
          tessedit_char_whitelist: CAPTCHA_CHARACTER_WHITELIST,
          user_defined_dpi: "300",
        });
        return worker;
      }).catch((error) => {
        workerPromise = null;
        throw error;
      });
    }
    return workerPromise;
  }

  async function recognizeWithTesseract(dataUrl) {
    const image = await loadImage(dataUrl);
    const prepared = prepareCaptchaImages(image);
    const worker = await getWorker();
    // Pass PNG data URLs instead of canvas elements: tesseract.js serializes
    // canvases with canvas.toBlob(), which can stall ~1s per pass in offscreen
    // iframes/headless Chromium. Data URLs encode in ~2ms and decode in-worker.
    const toPng = (canvas) => canvas.toDataURL("image/png");
    const passes = [
      { image: toPng(prepared.grayscale), mode: Tesseract.PSM.SINGLE_WORD, variant: "gray" },
      { image: toPng(prepared.grayscale), mode: Tesseract.PSM.RAW_LINE, variant: "gray" },
      { image: toPng(prepared.binary), mode: Tesseract.PSM.SINGLE_WORD, variant: "bin" },
      { image: toPng(prepared.thinThreshold), mode: Tesseract.PSM.SINGLE_WORD, variant: "thin" },
      { image: toPng(prepared.eroded), mode: Tesseract.PSM.SINGLE_WORD, variant: "eroded" },
    ];
    const results = [];
    for (passIndex = 0; passIndex < passes.length; passIndex++) {
      await worker.setParameters({ tessedit_pageseg_mode: passes[passIndex].mode });
      const result = await worker.recognize(passes[passIndex].image);
      results.push({ text: result.data.text, confidence: result.data.confidence, variant: passes[passIndex].variant });
    }
    passIndex = -1;
    const text = selectCaptchaText(results);
    if (!text) throw new Error("OCR không đọc được mã CAPTCHA.");
    return text;
  }

  async function recognize(dataUrl) {
    try {
      const result = await recognizeWithModel(dataUrl);
      if (result.text.length === CAPTCHA_LENGTH && result.confidence >= MODEL_MIN_CONFIDENCE) {
        return { text: result.text, engine: "model" };
      }
    } catch (error) {
      /* fall through to Tesseract */
    }
    const text = await recognizeWithTesseract(dataUrl);
    return { text, engine: "tesseract" };
  }

  async function runJob(id, dataUrl) {
    currentId = id;
    passIndex = -1;
    try {
      const result = await recognize(dataUrl);
      post({ type: "result", id, text: result.text, engine: result.engine });
    } catch (error) {
      post({ type: "error", id, error: error && error.message ? error.message : "OCR failed" });
    } finally {
      currentId = null;
      passIndex = -1;
    }
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== "gdt-check-content") return;
    if (data.type === "warm") {
      getModel().then(() => post({ type: "warmed" })).catch(() => {});
      return;
    }
    if (data.type !== "recognize") return;
    if (typeof data.dataUrl !== "string" || !data.dataUrl.startsWith("data:image/")) return;
    const id = data.id;
    queue = queue.then(() => runJob(id, data.dataUrl)).catch(() => {});
  });

  post({ type: "ready" });
})();
