# In-browser document ingestion and OCR (OCRia-nano-1 centred), December 2026

Verdict in one line: **OCRia-nano-1 is not a VLM. It is an 8.1M-parameter set of ONNX models (about 31 MB in total, 1.5 MB minimum) that already runs client-side through `@llamaindex/liteparse-wasm` on CPU WebAssembly. It does not need WebGPU, transformers.js or WebLLM, and it needs no conversion.** It is technically the right default OCR and layout engine for the browser KB. The blocker is its **licence**, not its feasibility. Free commercial use stops at $2M revenue or funding, and "Competing Service" use is excluded. Get a legal sign-off, or a commercial licence from LlamaIndex, before shipping it as the default.

## 1. OCRia-nano-1: what it is, its files, and whether it runs in the browser

### Takeaway
OCRia-nano-1 (released 23 Nov 2026) is a pipeline of seven small ONNX models:
- a line detector
- a script router
- four CTC recognizers
- LayoutNet, a combined table and layout model

LiteParse runs these models and writes Markdown or JSON with bounding boxes in PDF points. The official WASM build runs them with `tract` on a single CPU thread with SIMD, at about 1–4 s per scanned page on a laptop. WebGPU and ONNX export questions don't apply, because the models ship as ONNX already and the browser path is supported out of the box.

### Cited Findings
**Identity and architecture**
- HF metadata: `library_name: liteparse`, `pipeline_tag: image-to-text`, tags `onnx`, `cpu`, `parsebench`, `license: other` (`ocria-nano-1-license`), arXiv 2611.38018. Repo created 2026-11-03, last modified 2026-12-04, about 26.8k downloads and 506 likes. Linked Spaces include several browser demos, e.g. `hari31416/ocria-nano-1-browser-demo` and `haseeb/ocria-nano-1-browser`. — [HF API](https://huggingface.co/api/models/llamaindex/OCRia-nano-1)
- "An 8.1M-parameter model pipeline for document parsing on CPU… pairs a detector–recognizer OCR stack with LayoutNet, a joint table and layout model… distilled from OCRia-1, our 4B document VLM, with 1/500th of its parameters." — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- Component table from the model card. The OCR stack alone is 3.9M parameters. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)

  | Component | Description | Parameters |
  |---|---|---|
  | `det.onnx` | Depthwise-separable segmentation detector of text lines | 0.08M |
  | `router.onnx` | Picks a recognizer for each line and detects upside-down lines | 0.04M |
  | `rec_latin.onnx` | CTC, int8, 791 characters | 0.80M |
  | `rec_world.onnx` | CTC, about 17 scripts | 0.98M |
  | `rec_rtl.onnx` | Arabic and Hebrew | 0.71M |
  | `rec_cjk.onnx` | Chinese, Japanese, Korean | 1.27M |
  | `tablenet.onnx` / `.bin` (LayoutNet) | "6-layer transformer over text units with a CNN image branch: table, row, column, cell and layout-block relations, 13 layout classes" | 4.27M |
  | **Total** | | **8.1M** |

- The blog calls it "seven specialized document models with 8.1 million parameters", "built for massive high-volume ingestion and agents… the default first pass… even if the hardest documents require larger VLMs". — [LlamaIndex blog, 23 Nov 2026](https://www.llamaindex.ai/blog/introducing-ocria-nano-1)
- The card says these "are not a standalone model with its own inference script. LiteParse renders the page, runs the detector, router and recognizers, merges the OCR text with the PDF text layer, runs LayoutNet, and writes Markdown or JSON with bounding boxes." — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)

**Exact files and sizes**

File tree at revision `fcc83535`. `usedStorage` is 72,141,471 B. — [HF tree API](https://huggingface.co/api/models/llamaindex/OCRia-nano-1/tree/main?recursive=true)

| File | Bytes |
|---|---|
| `det.onnx` | 347,580 |
| `det.meta.json` | 17 (`{"thresh": 0.55}`) |
| `router.onnx` | 159,029 |
| `rec_latin.onnx` | 943,530 |
| `rec_latin.u8.onnx` | 943,530 |
| `rec_latin.charset.json` | 4,933 |
| `rec_cjk.onnx` | 5,077,778 |
| `rec_cjk.charset.json` | 43,274 |
| `rec_rtl.onnx` | 2,842,451 |
| `rec_rtl.charset.json` | 1,876 |
| `rec_rtl.meta.json` | 20 (`{"visual_rtl": true}`) |
| `rec_world.onnx` | 3,913,987 |
| `rec_world.charset.json` | 11,602 |
| `tablenet.onnx` | 17,182,635 |
| `tablenet.bin` | 17,084,482 |
| `config.json` | 525 |
| `LICENSE` | 18,383 |
| `README.md` | 10,337 |
| Asset PNGs | – |

- `config.json` declares `"runtime": "onnxruntime"`. Recognizers are keyed `latin`, `cjk`, `rtl` and `world`. `recognizers_x86_no_vnni.latin = rec_latin.u8.onnx`, a uint8 copy "LiteParse loads on x86-64 CPUs without VNNI". — [config.json](https://huggingface.co/llamaindex/OCRia-nano-1/blob/main/config.json); [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)

**Input and output**
- Input: PDFs, images and Office documents. Office files are converted through LibreOffice, which is not available in WASM. Pages render at **250 DPI** for OCR by default. Script detection is automatic for each line, and `--ocr-language` is ignored. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1); [LiteParse OCRia guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/ocria-nano.md)
- Output, via LiteParse, as Markdown, text or JSON:
  - Tables as Markdown tables, or as HTML with `colspan`/`rowspan`.
  - Headings and lists come from LayoutNet classes.
  - Page headers and footers are removed by default (`keepHeadersFooters` keeps them).
  - `--extract-blocks` gives JSON layout blocks (heading, paragraph, table, figure…) with boxes linked to their text items.
  - Words and lines are JSON text items with bounding boxes and **OCR confidence**.
  - Sources: [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- The JSON text items have `x`, `y`, `width` and `height` **in PDF points, origin top-left, y down**. `emitWordBoxes` adds per-word sub-boxes. — [LiteParse visual-citations guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/visual-citations.mdx); [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)
- No formula/LaTeX or chart extraction is claimed for nano. Its ParseBench-2 **Charts** score is 3.1, against 77.4 for the OCRia-1 teacher. LaTeX formulas, chart-to-table and Mermaid diagrams are OCRia-1 (4B VLM) features. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1); [OCRia-1 card](https://huggingface.co/llamaindex/OCRia-1)

**Benchmarks**

All runs on the same 16 vCPU machine, from the technical report as quoted in the card. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)

| System | ParseBench-2 | OmniParseBench | ParseBench-1 | olmOCR-bench | BHL CER | Pages/s |
|---|---|---|---|---|---|---|
| LiteParse + OCRia-nano-1 | 59.2 | 74.8 | 52.7 | 60.9 | 0.048 | 27.8 |
| Indra 1.1.2 | 55.1 | – | – | – | – | 29.6 |
| Marker 2.2.0 fast | 52.5 | – | – | – | – | – |
| LiteParse + Tesseract | 48.7 | 42.3 | – | 45.7 | 0.275 | 14.2 |

- OCRia-nano-1 by ParseBench-2 dimension: Text 68.5, Formatting 82.2, Tables 59.5, Charts 3.1, Layout 72.4, Forms 69.8.
- Single-core latency: 426 ms mean and 862 ms P90 per page. OCR only (no LayoutNet): ParseBench-2 51.2, 325 ms/page.
- The scores are self-reported by LlamaIndex on its own benchmark (ParseBench). I found no independent replication.

**Browser runtime**
- The card's "Browser and edge (WebAssembly)" section says WASM and edge runtimes "fully support OCRia-nano".
  - API: `import init, { LiteParse, OcriaNano } from "@llamaindex/liteparse-wasm"; const ocria = await OcriaNano.fromUrl(); LiteParse.withOcriaNano({ ocrEnabled: true, outputFormat: "markdown" }, ocria).parse(pdfBytes)`.
  - "In WebAssembly the models run on one thread: about 1–4 s per scanned page on a laptop."
  - Source: [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- WASM details: it runs "the same detector, script router and recognizers as the native CLI, executed in WebAssembly (no server, no ONNX Runtime)".
  - Download tiers: det + router + Latin is **1.5 MB**; all four recognizers **13 MB**; LayoutNet (`tablenet.bin`) **17 MB**.
  - `fromUrl({ baseUrl, scripts, layout, verify })` lets you self-host the files and check sha256.
  - `OcriaNano.load({...})` takes raw `Uint8Array`s, so you can cache or bundle the files yourself.
  - The build "uses WebAssembly SIMD, available in all current browsers".
  - Native speed is 0.3–0.6 s/page using all cores. "Pages with a text layer are not OCR'd."
  - WASM output can differ by a few characters on noisy scans because of int8 rounding.
  - Source: [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)
- In the WASM build the ONNX models run on **tract** (Sonos), not ONNX Runtime. The crate feature is `ocria-nano = ["liteparse/ocria-nano-wasm"]` ("OCR + LayoutNet on tract… models come in as bytes"). PDFium is statically linked for wasm32 (`liteparse-pdfium-sys` 1.17.0). — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1); [liteparse-wasm Cargo.toml](https://github.com/run-llama/liteparse/blob/main/crates/liteparse-wasm/Cargo.toml)
- npm (registry, 2026-12-05):
  - `@llamaindex/liteparse-wasm` 2.22.0 (Apache-2.0), unpacked 22,987,473 B, published 2026-12-04.
  - `@llamaindex/liteparse` 2.22.0 (Node), unpacked 35.6 MB.
  - Source: [npm registry](https://registry.npmjs.org/@llamaindex/liteparse-wasm)
- WASM limits:
  - DOCX/XLSX/PPTX conversion does not work (it needs LibreOffice), and neither does built-in Tesseract.
  - `ocrEnabled` defaults to false.
  - `maxPages` defaults to 1000.
  - "PDF parsing and rendering remain single-threaded in WASM… LiteParse does not create Web Workers."
  - The custom `ocrEngine.recognize(png, w, h, lang) → [{text, bbox:[x1,y1,x2,y2], confidence}]` hook plus `numWorkers` lets you plug in your own worker pool (e.g. tesseract.js).
  - Source: [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)
- Images are accepted directly: `parse`, `isComplex` and `openBatchSession` take PNG, JPEG, TIFF, WebP, BMP, GIF and SVG as a one-page document, sized from DPI metadata or 150 dpi by default. — [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)
- `onOcrPage(page)` streams OCR pages early, possibly out of order. These previews have no `blocks` and empty `markdown`, and "are not memory-bounded streaming". — [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)

**ONNX export, transformers.js and WebLLM**
- The repo **is** ONNX (tags `onnx`; files `*.onnx`). Its library is `liteparse`, not `transformers`, and it has no `config.json` in transformers format. I found no onnx-community or Xenova copy, and none is needed. — [HF API](https://huggingface.co/api/models/llamaindex/OCRia-nano-1)
- The teacher **OCRia-1** is a 4B VLM (base `Qwen/Qwen3.5-4B`, `library_name: transformers`, BF16 weights, about 10.4 GB `usedStorage`), with GGUF and Ollama builds. It is a server/GPU model, not a browser candidate. — [OCRia-1 card](https://huggingface.co/llamaindex/OCRia-1); [HF API](https://huggingface.co/api/models/llamaindex/OCRia-1)

**License (critical)**
- Card summary:
  - Free for research, and for personal use.
  - Free for "commercial use by organizations under $2M in annual revenue and under $2M in total funding".
  - "Commercial license needed above those thresholds, and for any use in a document parsing, OCR or extraction product or service that competes with LlamaParse or LlamaCloud, whatever your size."
  - Source: [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- License text, based on AI Pubs Open RAIL-M v0.1:
  - Attachment A(a)/(b) bar use if the entity had more than $2,000,000 gross revenue or raised more than $2,000,000 funding, except personal or research use.
  - A(c) bars use "to provide, or as part of, a Competing Service". This is defined as anything "that offers document parsing, optical character recognition, or extraction of text, tables… from documents, and that competes with any product or service offered by Licensor".
  - §1A: the charset/meta JSON files are "Licensed Code… not open-source software" under the same restrictions.
  - §5: you "shall require all of Your users… to comply".
  - §7: attribution, a link, and a copy of the license.
  - §8: share-alike for derivatives. Outputs can't be used to distil other than for research.
  - LiteParse itself is Apache-2.0 and tract is Apache/MIT.
  - Source: [LICENSE](https://huggingface.co/llamaindex/OCRia-nano-1/blob/main/LICENSE)

### Inferences
**Feasibility**
- "Can it run with transformers.js / WebGPU / WebLLM?" is the wrong frame. The supported and best path is `@llamaindex/liteparse-wasm` in a dedicated Web Worker, on CPU. WebGPU availability is irrelevant to OCRia-nano.
- That makes it far more portable than any VLM. It should run on any browser with WASM SIMD, including Firefox on Linux and Intel Macs, which lack WebGPU.

**Download size**

| Item | Size |
|---|---|
| WASM binary | Several MB, below the 23 MB unpacked npm size, which includes JS and typings. I did not measure the `.wasm` alone. |
| Latin only | ~1.5 MB |
| Latin + LayoutNet | ~18.5 MB |
| All four recognizers + LayoutNet | ~30.5 MB (`det` 0.35 + `router` 0.16 + `rec_latin` 0.94 + `rec_cjk` 5.08 + `rec_rtl` 2.84 + `rec_world` 3.91 + `tablenet.bin` 17.08 MB). This is my arithmetic from the tree. |

Recommended download plan:
- Download Latin plus LayoutNet up front.
- Lazy-load CJK, RTL and World when the router or the language settings need them. Lines routed to a missing recognizer fall back to Latin.
- Self-host the files on the app's origin (`baseUrl`) and cache them with the Cache API or OPFS.
- With self-hosting, model fetches go to your origin rather than huggingface.co, and documents never leave the browser either way.

**Memory and latency**
- Memory: an 8M-parameter model is a few tens of MB of weights. The dominant cost is the rendered page raster. A Letter/A4 page at 250 DPI is about 2125×2750 px, roughly 23 MB as RGBA (my arithmetic). Keep `numWorkers` low and do not render many pages at once.
- Throughput: about 1–4 s/page on one thread. For parallelism, run N separate workers, each with its own WASM instance plus models, over disjoint `targetPages` ranges. With 4 workers, a 300-page scanned PDF should take roughly 2–5 minutes. This is an extrapolation, not measured.

**Quality**
- About Marker or Tesseract+ level, with better tables. Fine for typed scans and simple or medium tables.
- Not suitable for:
  - charts
  - math and formulas
  - handwriting (not claimed)
  - very complex tables
- Those pages should be flagged "low-confidence" in the index and offered for opt-in heavy processing.

**Licence**
- dLLM Chat is plausibly above the $2M thresholds, or could become so.
- A KB chat that parses uploaded documents could arguably be read as including "document parsing… extraction" functionality.
- §5 requires passing restrictions on to end users. This needs legal review before default-on shipping.
- Mitigation: make OCRia-nano-1 a separately downloaded, user-opted-in component (the user fetches the weights, as with `lit models pull`), keep tesseract.js as the licence-clean default, or buy a licence. Whether user-initiated download changes the licensing analysis is a legal question, not answered here.

### Gaps
- I did not read the arXiv technical report (2611.38018) itself. The figures come from the card and the blog.
- I did not independently benchmark WASM latency or peak memory. "1–4 s/page" is LlamaIndex's own figure.
- I did not measure the exact `.wasm` binary size inside the npm package.
- It is unclear whether tract in WASM uses multithreading or relaxed SIMD in future versions. The docs say single-thread today (v2.22.0).
- There is no official guidance on a commercial licence price.

## 2. When to run OCR: a per-page router

### Takeaway
Route per page using cheap text-layer signals. LiteParse already exposes them: `parser.isComplex(bytes)` returns `needsOcr` plus reasons (`scanned`, `no-text`, `sparse-text`, `embedded-images`, `garbled`, `vector-text`, `annotation-text`) and layout signals (`multi-column`, `table-likely`, `dense-graphics`). Use pdf.js text for born-digital pages, OCRia for pages where `needsOcr` is true, and LayoutNet (no OCR) for born-digital pages that are layout-complex.

### Cited Findings
- `isComplex` is described as "a cheap, text-layer-only pass that returns one entry per page with a `needsOcr` verdict and the signals behind it". — [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)
- Per-page fields: `text_length`, `text_coverage`, `has_substantial_images`, `image_block_count`, `image_coverage`, `largest_image_coverage`, `full_page_image`, `uncovered_vector_area`, `is_garbled`, `page_area`, `needs_ocr`, `reasons`. Layout fields: `column_count`, `ruled_table_count`, `ruled_table_coverage`, `text_table_run_count`, `figure_count`, `figure_coverage`.
  - "Layout complexity is deliberately separate from `needs_ocr`… layout reasons never make `needs_ocr` true."
  - The reason list is open-ended.
  - Source: [LiteParse complexity guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/complexity.mdx)
- LiteParse "merges the OCR text with the PDF text layer". In WASM, "pages with a text layer are not OCR'd". — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1); [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)
- LayoutNet classifies blocks "from the PDF text layer alone" on multi-column born-digital pages. It also runs on scanned pages. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- The current app uses pdfjs-dist `getTextContent()` per page, capped at `MAX_PDF_PAGES = 300` and `MAX_FILE_BYTES = 10 MB`, in `lib/attachments/extract.ts`. pdfjs-dist is at 6.5.438 (npm, 2026-11-01). — repo file `/home/user/dLLM-Chat/lib/attachments/extract.ts`; [npm](https://registry.npmjs.org/pdfjs-dist)

### Inferences
Recommended router, computed in the ingestion worker:

1. **Probe:** run `isComplex` on the whole PDF. It is text-layer only and cheap. Alternatively, use pdf.js `getTextContent()` + `getOperatorList()` to compute the same signals yourself:
   - chars/page
   - text-item bbox area ÷ page area
   - number and area of `paintImageXObject` ops
   - fraction of chars outside printable ranges, or U+FFFD, which indicates garbling or missing ToUnicode
2. **Born-digital, simple** (`!needsOcr && !layout.isComplex`): use pdf.js text items. They have exact glyph positions that match the viewer's text layer, so highlights are trivial.
3. **Born-digital, layout-complex** (`table-likely`, `multi-column`): run LiteParse with `ocrEnabled:false` for those pages (`targetPages`) to get reading order, tables and headings. This needs LayoutNet, which needs the WASM models loaded but not OCR.
4. **`needsOcr`** (`scanned`, `no-text` with a full-page image, `garbled`, `vector-text`): run OCRia-nano (250 DPI).
5. **`embedded-images` / `dense-graphics`:** keep the native text, then optionally OCR or caption the figures. This is low priority, and charts are poorly handled by nano anyway.
6. **`no-text` without an image:** blank page or divider; skip it.

Starting thresholds for a DIY probe (to tune):
- scanned if `full_page_image` and `text_length` < 50
- sparse if `text_coverage` < 2%
- garbled if more than 10% replacement or private-use characters

Store the route decision and signals per page so re-ingestion can upgrade pages later, e.g. with a server VLM.

### Gaps
- LiteParse's exact numeric thresholds for each reason were not inspected in the source.

## 3. Fallbacks when OCRia can't or shouldn't run

### Takeaway
Fallback order:
1. tesseract.js in workers, which is licence-clean (Apache-2.0) and plugs straight into LiteParse's `ocrEngine` hook.
2. Optionally, Granite-Docling-258M on transformers.js v4 with WebGPU, for high-quality page→DocTags/Markdown on capable devices. About 250 MB download in q4.
3. An explicit opt-in "process on server" mode, e.g. self-hosted OCRia-1, Granite-Docling or a cloud parser, with a clear notice that the document leaves the device.

Florence-2 is a captioning/OCR model, not a document-to-Markdown model.

### Cited Findings
**tesseract.js**
- tesseract.js 7.0.0 (Apache-2.0, published 2025-12-15), 1.41 MB unpacked.
- tesseract.js-core 6.1.2 is 30.6 MB unpacked. It ships several WASM variants and only one is loaded, so this is not a measured per-page download.
- `@tesseract.js-data/eng` 1.0.0 is 13.9 MB unpacked.
- Source: [npm registry](https://registry.npmjs.org/tesseract.js)
- Tesseract is the weaker engine: LiteParse+Tesseract scores 48.7 on ParseBench-2 (Tables 36.2) and CER 0.275, against 59.2 and 0.048 with OCRia-nano. Mean single-core latency is 751 ms/page. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)
- LiteParse WASM explicitly supports "a Web Worker running tesseract.js" as `ocrEngine`, with `numWorkers` concurrency. — [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)

**Granite-Docling-258M**
- `onnx-community/granite-docling-258M-ONNX` (transformers.js, image-text-to-text, apache-2.0).
- ONNX sizes:

  | Component | Variant sizes |
  |---|---|
  | `vision_encoder` | fp32 374 MB / fp16 187 / int8 93.9 / q4 63.5 / q4f16 54.8 |
  | `decoder_model_merged` | fp32 658 / fp16 329 / q8 166 / q4 104.7 / q4f16 93.4 |
  | `embed_tokens` | fp32 231 / fp16 115.6 / int8 57.8 |

- A q4f16 set totals roughly 55 + 93 + 58–116 ≈ **205–265 MB** (my sum).
- Source: [HF tree](https://huggingface.co/api/models/onnx-community/granite-docling-258M-ONNX/tree/main/onnx)

**Florence-2-base-ft**
- `onnx-community/Florence-2-base-ft` (transformers.js, MIT). q4f16 parts: vision 62.4 + encoder 25.7 + decoder_merged 56.5 + embed 78.8 MB ≈ 223 MB (my sum). — [HF tree](https://huggingface.co/api/models/onnx-community/Florence-2-base-ft/tree/main/onnx)

**Other models and runtimes**
- `onnx-community/SmolDocling-256M-preview-ONNX`: the HF API returned an auth error, so it is not publicly accessible under that id. Granite-Docling is IBM's successor line. — [HF API](https://huggingface.co/api/models/onnx-community/SmolDocling-256M-preview-ONNX)
- Versions: `@huggingface/transformers` 4.3.2 (2026-11-25), `@mlc-ai/web-llm` 0.2.89 (2026-11-17). — [npm registry](https://registry.npmjs.org/@huggingface/transformers)
- OCRia-1 (4B, BF16) is the server-side upgrade path, with GGUF/Ollama builds. LlamaParse serves a quantised version with a speculative decoder, about 10× faster. — [OCRia-1 card](https://huggingface.co/llamaindex/OCRia-1)

**WebGPU status** (MDN browser-compat-data, Dec 2026)

| Browser | WebGPU support |
|---|---|
| Chrome | Full since 144 on ChromeOS, macOS and Windows. Linux only on Intel Gen12+. Partial 113–143. |
| Chrome Android | Since 121 |
| Edge | Mirrors Chrome |
| Safari | Since 26, including iOS |
| Firefox | Partial since 141: Windows 141, Apple-silicon macOS Tahoe 145, older Apple-silicon macOS 147. **Not Linux, not Intel macOS, not service workers.** |

Source: [MDN BCD GPU.json](https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/GPU.json)

### Inferences
**Capability tiers**

| Tier | Device | OCR stack |
|---|---|---|
| A | WebGPU and ≥8 GB device memory (`navigator.deviceMemory` / `gpu.requestAdapter()` limits) | OCRia-nano by default, plus an optional Granite-Docling "enhance this page" action for tables or equations |
| B | No WebGPU | OCRia-nano (CPU) or tesseract.js |
| C | Licence-restricted deployment | tesseract.js via LiteParse `ocrEngine`, so you keep LiteParse's merge, layout and Markdown without the OCRia weights. Whether LayoutNet (`tablenet`) is usable without OCRia depends on the same licence, since it is part of the OCRia-nano-1 model files. |

- Granite-Docling at about 250 MB, with autoregressive decoding of a full page (thousands of tokens), is likely tens of seconds per page even on WebGPU. That is unsuitable for bulk ingestion of thousands of pages, so use it only per page on demand. This is unmeasured.
- WebLLM/MLC targets text LLMs, and I found no document-OCR model packaged for it. Not recommended for this task.
- **Opt-in server mode:** show per-document consent naming the destination, send only the pages routed as "needs heavy OCR", never persist them server-side, and record `processedBy: "server:<model>"` in the page provenance.

### Gaps
- I found no first-party per-page latency numbers for Granite-Docling or Florence-2 on WebGPU in transformers.js v4.
- I did not verify the Granite-Docling DocTags→Markdown conversion in JS. docling-core is Python, so a JS DocTags parser would be needed.

## 4. Other formats in the browser

### Takeaway
LiteParse WASM handles PDFs and images only, because its Office conversion needs LibreOffice. All other formats need JS parsers that emit the same normalized `Block[]` model as PDFs (heading, paragraph, list, table, figure, code, with `locator`s):

| Format | Approach |
|---|---|
| DOCX | mammoth `convertToHtml` → HTML → blocks |
| PPTX | JSZip + DrawingML XML, including notes |
| XLSX | SheetJS from its CDN, or exceljs |
| CSV | papaparse |
| HTML / pasted pages | defuddle or Readability, then turndown |
| EPUB | JSZip + OPF spine, per-chapter HTML |
| Images | exifr metadata + OCRia OCR |

### Cited Findings
npm registry versions as of 2026-12-05. — [npm registry](https://registry.npmjs.org/)

| Package | Version | Publish date | Licence | Unpacked size | Notes |
|---|---|---|---|---|---|
| mammoth | 1.13.0 | 2026-09-26 | BSD-2 | 1.67 MB | |
| docx-preview | 0.4.1 | 2026-09-21 | Apache-2.0 | 0.98 MB | |
| jszip | 3.10.2 | 2026-09-08 | MIT/GPL-3 | 0.69 MB | |
| @mozilla/readability | 0.6.0 | 2025-03-03 | Apache-2.0 | 0.15 MB | |
| defuddle | 0.19.13 | 2026-11-20 | MIT | 2.83 MB | |
| turndown | 7.2.5 | 2026-11-04 | MIT | 0.19 MB | |
| papaparse | 5.7.1 | 2026-11-11 | MIT | 0.27 MB | |
| exceljs | 4.4.0 | 2024-12 | MIT | 21.8 MB | |
| xlsx | 0.18.5 | – | – | – | The npm registry shows the old 0.18.5. SheetJS distributes newer builds from its own CDN, outside the registry; known from background, not fetched here. |
| epubjs | 0.3.93 | 2023-09 | – | – | Stale |
| exifr | 7.1.3 | 2022 | – | – | |
| unpdf | 2.2.3 | – | – | – | |

- LiteParse WASM: "DOCX/XLSX/PPTX conversion — requires LibreOffice, which isn't available in the browser". — [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)
- The app currently uses `mammoth.extractRawText`, which loses headings and tables. — `/home/user/dLLM-Chat/lib/attachments/extract.ts` (lines ~259–265)

### Inferences
**DOCX**
- Switch to `mammoth.convertToHtml` and walk the HTML to blocks. Mammoth maps Word styles to h1–h6, lists and tables. Turndown is the alternative.
- Citation locator: `{docId, blockIndex, headingPath, charStart, charEnd}`. There are no pages, because DOCX page breaks are layout-dependent.
- docx-preview is a renderer for the viewer, useful for highlighting the cited paragraph, not for extraction. Raw `word/document.xml` via JSZip is only worth it for tracked changes, comments or footnotes that mammoth drops.

**PPTX**
- Read `ppt/presentation.xml` for slide order, then `ppt/slides/slideN.xml` for `a:t` runs grouped by `p:sp` shapes, with title placeholder → heading.
- Speaker notes are in `ppt/notesSlides/`. Tables are `a:tbl`. Images come via `ppt/slides/_rels`, and can be OCR'd if they contain text.
- Locator: `{slide: N, shapeId}`.

**XLSX/CSV**
- One block per sheet. Use row-range chunks (e.g. 50 rows) with header rows repeated in each chunk.
- Locator: `{sheet, A1 range}`.
- Don't Markdown-ify huge sheets. Keep a columnar copy for grep and BM25.

**HTML / web pages**
- Pasted HTML and saved `.html`/MHTML files: parse with DOMParser in a worker, using linkedom or a similar library because DOMParser isn't available in workers. Then run defuddle or Readability and turndown, keeping h1–h6 and tables.
- Fetching a URL requires a server proxy because of CORS, which reveals the URL (and possibly cookies-free content) to the server. Make it an explicit opt-in, and recommend that users "save page" or paste content instead.
- Locator: `{url, headingPath, charOffset}` plus a text-fragment (`#:~:text=`) for citing back.

**EPUB**
- JSZip, then `META-INF/container.xml` → OPF spine → XHTML chapters → the same HTML pipeline.
- Locator: `{chapterHref, charOffset}`. A CFI is optional.

**Markdown and code**
- Store verbatim. Split Markdown by headings and code by top-level symbols, with line numbers as the locator.

**Images**
- Use exifr for date, GPS and orientation. Apply the EXIF orientation before OCR. Treat GPS as sensitive: strip it from anything sent to Mercury.
- OCR with OCRia-nano (LiteParse takes image bytes directly).
- Optional captioning with Florence-2 on WebGPU, only on demand.

## 5. Structure-aware chunking for citations

### Takeaway
Persist a **block-level canonical document** with stable IDs and dual locators:
- character offsets into the normalized Markdown
- source geometry: page and bbox in PDF points for PDFs and images; slide, sheet or heading path for Office and HTML

Derive the separate chunkings from it (BM25, embeddings, RLM reads) and never let a chunk cross a page or table boundary without recording each piece's sub-locator.

### Cited Findings
- LiteParse JSON gives per-page `text_items` with `x/y/width/height` in PDF points (top-left origin). It can also give per-word boxes (`emitWordBoxes`), layout `blocks` linked to text items (`extractBlocks`), structure trees, annotations and links. — [visual-citations guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/visual-citations.mdx); [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)
- Headers and footers are removed from Markdown by default. Tables are written as Markdown, or as HTML with spans. — [Model card](https://huggingface.co/llamaindex/OCRia-nano-1)

### Inferences
**Data model**

```
Doc{ id, sha256, name, mime, pages, createdAt, pipelineVersion }
Page{ docId, n, w, h, route, ocrEngine, confidenceMean, status }
Block{ id, docId, page|slide|sheet, kind, headingPath[], md, mdStart, mdEnd, bbox?, items: [{text, mdStart, mdEnd, bbox, conf}] }
```

- The span map (`items`) lets a cited character span in the Markdown resolve to a union of bboxes.

**Highlighting**
- pdf.js user space is bottom-left. Convert LiteParse top-left points with `y_pdf = pageHeight − (y + h)`, then `viewport.convertToViewportRectangle`. Alternatively, draw an overlay div scaled by `viewport.scale` directly from top-left points. Both remove the need for text-layer matching.
- For born-digital pages, pdf.js `TextItem.transform` gives native positions, so you can highlight via text-layer spans.
- For OCR pages there is no text layer, so draw boxes.

**Chunk sizes** (heuristics; I fetched no benchmark source for these)

| Use | Size | Rules |
|---|---|---|
| BM25 | ~100–250 words | Block-aligned; prepend headingPath as an indexed field |
| Embeddings | ~200–400 tokens, ~10–15% overlap | Never cross a page or slide; tables chunked by row groups with the header repeated; table caption attached |
| RLM reads | Larger, whole blocks or 1–3 pages (~2–8k tokens) | Addressed by `docId:page` or `docId:block-range`. Since mercury-3 has 1M context, only selected ranges are sent. |

- Citations should be emitted as `[doc, page, blockId, charStart–charEnd]`. The viewer maps these to bboxes.
- Keep header/footer text out of chunks, but keep printed page labels (e.g. "iv", "12") mapped to physical page indices.

## 6. Off-main-thread ingestion, resumability and memory

### Takeaway
Run ingestion in a dedicated worker pipeline:
- one coordinator worker holding a persistent job queue in IndexedDB
- N OCR workers, each with its own liteparse-wasm instance (LiteParse creates no workers and is single-threaded)

Process PDFs in bounded page batches with `openBatchSession` (default 25 pages), checkpoint every page, and keep original bytes in OPFS rather than in memory.

### Cited Findings
- `openBatchSession(data, batchSize)`:
  - "Yields `batchSize` pages at a time (default 25), which bounds both the Rust-side result and the JS objects built from it — the wasm heap has a hard ceiling, so a large document parsed whole can exhaust it."
  - Cross-page passes (header/footer removal, image dedup) only see their batch.
  - You must call `free()` on the session, because wasm-bindgen objects aren't garbage-collected.
  - `onOcrPage` does not apply to `nextBatch()`.
  - Source: [liteparse-wasm lib.rs](https://github.com/run-llama/liteparse/blob/main/crates/liteparse-wasm/src/lib.rs); [liteparse-wasm README](https://github.com/run-llama/liteparse/blob/main/packages/wasm/README.md)
- "PDF parsing and rendering remain single-threaded in WASM… LiteParse does not create Web Workers. To process OCR jobs in parallel, supply an engine that supports concurrent jobs." "Active calls can keep up to `numWorkers` rendered page rasters in memory." — [browser-usage guide](https://github.com/run-llama/liteparse/blob/main/docs/src/content/docs/liteparse/guides/browser-usage.md)
- OffscreenCanvas support: Chrome 69, Firefox 105, Safari 16.4. — [MDN BCD](https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/OffscreenCanvas.json)
- The app currently caps PDFs at 10 MB and 300 pages for chat attachments. A KB needs separate, much larger limits. — `/home/user/dLLM-Chat/lib/attachments/extract.ts`

### Inferences
**Pipeline**
1. On drop, compute a sha256 (streamed) for dedup, write the bytes to OPFS, and add a Doc row plus Page rows (`status: pending`) to IndexedDB.
2. The coordinator dispatches page ranges. Each OCR worker opens the PDF from OPFS, using `createSyncAccessHandle` in the worker or reading the file. The worker runs `isComplex`, then `openBatchSession` with `targetPages` covering its range, and writes each page's blocks plus Markdown in one IndexedDB transaction before marking it `done`.
3. The index builders (BM25, embeddings) consume `done` pages incrementally.

**Controls and resume**
- Pause: the coordinator stops dispatching.
- Cancel: `worker.terminate()`, which is the only reliable way to abort a WASM call in progress, then respawn.
- Resume after reload: re-queue any pages with status ≠ `done`. Idempotency comes from the `(docId, page, pipelineVersion)` key.
- Progress: a `BroadcastChannel` to the UI.
- Call `navigator.storage.persist()`, and show `navigator.storage.estimate()`, before large imports.

**Memory**
- liteparse-wasm takes the whole PDF as a `Vec<u8>` copied into the wasm32 heap, which has a hard ceiling (4 GiB address space, often less in practice).
- The PDF bytes, plus PDFium state, plus `numWorkers` rasters (about 23 MB each at 250 DPI), plus a 25-page batch result, should fit comfortably for PDFs up to a few hundred MB per worker.
- For thousand-page or gigabyte PDFs, use 1–2 OCR workers and batch size 10–25, and free sessions between batches.
- For very large files, consider splitting by page range with pdf-lib or pdf.js before handing them to WASM. This is unverified.
- Each worker instance duplicates the PDF bytes and models (~30 MB). On low-memory devices (`deviceMemory` ≤ 4), use a single worker.

**Rendering**
- For the viewer, keep pdf.js (already present, with text layer and highlights).
- For OCR, LiteParse renders internally with PDFium at 250 DPI, so there is no need to render with OffscreenCanvas. OffscreenCanvas plus pdf.js is only needed for the tesseract.js `ocrEngine` path, and for thumbnails.

### Gaps
- I did not measure actual per-worker memory for liteparse-wasm on large PDFs, or the wasm heap ceiling on Safari or iOS (iOS Safari is known to be stricter; unverified here).
- Whether `OcriaNano` handles can be shared across workers: they can't, because WASM memory is per instance, so each worker loads its own copy (inferred).
