// Load the reader matchers without Monaco.
window.PdfSelectionOptions = { nativeEditor: true };
await import("./pdfdiff/pdf-connection.js");
const { lowerBound, PdfConnections } = window.PdfSelectionDiff;

export function rectAtPoint(range, { clientX: x, clientY: y }) {
  for (const rect of range.getClientRects()) {
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return rect;
  }
}

// Read styles at copy time, after the book stylesheet has been applied.
export function rangeContent(range, { markdown = false, tag = "div", fallback = "" } = {}) {
  const html = markdown ? null : document.createElement(tag);
  function visit(node, parent, bold = false, italic = false) {
    if (range && !range.intersectsNode(node)) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      const start = node === range?.startContainer ? range.startOffset : 0;
      const end = node === range?.endContainer ? range.endOffset : node.length;
      const text = node.data.slice(start, end);
      parent?.append(text);
      return markdown ? text.replace(/[\\*]/g, "\\$&") : text;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches("script,style,button,.endOfContent")) return "";
    const style = getComputedStyle(node);
    const heavy = Number(style.fontWeight) >= 600;
    const slanted = style.fontStyle !== "normal";
    const addBold = markdown && !bold && (heavy || node.matches("strong,b"));
    const addItalic = markdown && !italic && (slanted || node.matches("em,i"));
    if (parent) {
      const link = node.matches("a[href]") && /^https?:/.test(node.href);
      const keep = node.matches("p,br,blockquote,h1,h2,h3,h4,h5,h6,ol,ul,li,pre,code,sup,sub,u,s,em,i,strong,b");
      const part = document.createElement(link ? "a" : keep ? node.localName : "span");
      if (link) part.href = node.href;
      if (heavy) part.style.fontWeight = "bold";
      if (slanted) part.style.fontStyle = style.fontStyle;
      if (style.textDecorationLine !== "none") part.style.textDecoration = style.textDecorationLine;
      if (keep || part.attributes.length) parent = parent.appendChild(part);
    }
    let text = node.localName === "br" ? "\n" : "";
    for (const child of node.childNodes) text += visit(child, parent, bold || addBold, italic || addItalic);
    const mark = (addBold ? "**" : "") + (addItalic ? "*" : "");
    if (mark) text = text.replace(/\S(?:.*\S)?/g, match => mark + match + mark);
    return node.matches("p,li") ? text + "\n\n" : text;
  }
  let root = range?.commonAncestorContainer;
  if (root?.nodeType === Node.TEXT_NODE) root = root.parentElement;
  while (root?.parentElement && getComputedStyle(root).display === "inline") root = root.parentElement;
  const text = visit(root || document.createTextNode(fallback), html).trim().replace(/\n\s*\n/g, "\n\n");
  return { html, text };
}

// Standalone rendered-text subset of editor-core's HtmlTextIndex.
class HtmlTextIndex {
  constructor(root) {
    this.doc = root.ownerDocument;
    this.nodes = [];
    this.ends = [];
    this.raw = "";
    const walker = this.doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (!node.length || node.parentElement.closest("script,style,.endOfContent")) continue;
      this.raw += node.data;
      this.nodes.push(node);
      this.ends.push(this.raw.length);
    }
  }

  offset(node, pos) {
    const text = node.nodeType === Node.TEXT_NODE;
    if (!text && node.nodeType !== Node.ELEMENT_NODE) return null;
    const boundary = this.doc.createRange();
    boundary.setStart(node, text ? 0 : pos);
    const i = lowerBound(this.nodes, 0, item => boundary.comparePoint(item, 0));
    if (text && this.nodes[i] !== node) return null;
    return (this.ends[i - 1] || 0) + (text ? pos : 0);
  }

  offsets(range) {
    const start = this.offset(range.startContainer, range.startOffset);
    const end = this.offset(range.endContainer, range.endOffset);
    if (start != null && end != null && start <= end) return { start, end };
  }

  range(start, end) {
    if (!(start >= 0 && start < end && end <= this.raw.length)) return null;
    const a = lowerBound(this.ends, start + 1), b = lowerBound(this.ends, end);
    const range = this.doc.createRange();
    range.setStart(this.nodes[a], start - (this.ends[a - 1] || 0));
    range.setEnd(this.nodes[b], end - (this.ends[b - 1] || 0));
    return range;
  }

  anchor(start, end) {
    const text = this.raw.slice(start, end);
    const quote = text.trim();
    return quote ? { start: start + text.indexOf(quote), quote } : null;
  }

  locate({ start, quote, prefix = "", suffix = "" }) {
    const context = prefix + quote + suffix;
    if (start >= prefix.length && this.raw.startsWith(context, start - prefix.length)) return start;
    const match = this.raw.indexOf(context);
    if (match >= 0 && this.raw.indexOf(context, match + 1) < 0) return match + prefix.length;
    return context === quote ? null : this.locate({ quote });
  }
}

function reveal(range, pane) {
  const rect = range.getBoundingClientRect();
  const box = pane.getBoundingClientRect();
  if (rect.top < box.top || rect.bottom > box.bottom)
    pane.scrollTop += rect.top - box.top - box.height / 3;
  if (rect.left < box.left || rect.right > box.right)
    pane.scrollLeft += rect.left - box.left - box.width / 3;
}

export class DocumentModel {
  constructor(root, showSelection) {
    this.html = new HtmlTextIndex(root);
    this.showSelection = showSelection;
  }

  clear() {
    CSS.highlights.delete("counterpart");
    this.pending = this.target = this.selection = null;
  }

  async bindPdf(pdf, viewer, first, end) {
    this.source = this.targetIndex = null;
    this.viewer = viewer;
    this.locator = null;
    if (!pdf) return this.clear();
    const locator = this.locator = new PdfLocator({}, {
      isCurrent: () => this.locator === locator,
      waitForIdle() {}
    });
    const source = new PdfConnections(locator, { raw: this.html.raw });
    const numbers = Array.from({ length: end - first }, (_, i) => first + i + 1);
    let target;
    try {
      target = await locator.indexDocument(pdf, numbers, source);
    } catch (error) {
      if (this.locator === locator) console.warn("PDF 文本读取失败", error);
      return;
    }
    if (!target || this.locator !== locator) return;
    source.connect(target);
    this.source = source;
    this.targetIndex = target;
    if (this.pending) return this.match(this.pending);
    this.refresh();
  }

  refresh(page) {
    if (this.target) return this.highlight(page);
    const selection = getSelection();
    if (this.selection && selection.rangeCount && selection.getRangeAt(0) === this.selection)
      this.showSelection();
  }

  match(anchor) {
    this.clear();
    this.pending = anchor;
    if (!this.source) return;
    const target = this.source.range(this.targetIndex, anchor.start, anchor.start + anchor.quote.length);
    if (!target || target.start >= target.end) return;
    target.pages = this.targetIndex.pages.filter(p => p.end > target.start && p.start < target.end && p.start < p.end);
    this.target = target;
    this.highlight();
  }

  layer(page) {
    const view = this.viewer.getPageView(page.number - 1);
    const layer = view?.div.querySelector(".textLayer");
    if (!layer?.firstChild || !view.pdfPage || !page.parts.length) return;
    return layerFonts(view, layer, () => this.refresh(page.number))?.spans;
  }

  highlight(rendered) {
    if (!this.target) return;
    const { start, end, pages } = this.target;
    const first = pages[0];
    if (rendered && !pages.some(page => page.number === rendered)) return;
    const ranges = [];
    for (const page of pages) {
      const spans = this.layer(page);
      if (!spans) {
        if (!rendered && page === first) this.viewer.currentPageNumber = page.number;
        continue;
      }
      for (const part of page.parts) {
        if (part.end <= start || part.start >= end) continue;
        const node = spans.get(part.item).firstChild;
        const range = document.createRange();
        range.setStart(node, Math.max(0, start - part.start));
        range.setEnd(node, Math.min(end, part.end) - part.start);
        ranges.push(range);
      }
    }
    CSS.highlights.set("counterpart", new Highlight(...ranges));
    if (ranges.length && (!rendered || rendered === first.number))
      reveal(ranges[0], document.querySelector(".pdf-stage"));
  }

  select(range) {
    const span = this.html.offsets(range);
    const anchor = span && this.html.anchor(span.start, span.end);
    if (anchor) this.match(anchor);
    return anchor;
  }

  selectPdf(range) {
    this.clear();
    this.selection = range;
    if (!this.source) return;
    let start = Infinity, end = -1;
    for (const page of this.targetIndex.pages) {
      const view = this.viewer.getPageView(page.number - 1);
      if (!view?.div.isConnected || !range.intersectsNode(view.div)) continue;
      const spans = this.layer(page);
      if (!spans) continue;
      for (const part of page.parts) {
        const node = spans.get(part.item).firstChild;
        if (!range.intersectsNode(node)) continue;
        const a = node === range.startContainer ? part.start + range.startOffset : part.start;
        const b = node === range.endContainer ? part.start + range.endOffset : part.end;
        if (a >= b) continue;
        start = Math.min(start, a);
        end = Math.max(end, b);
      }
    }
    if (start >= end) return;
    const mapped = this.source.range(this.targetIndex, start, end, true);
    if (!mapped) return;
    const { start: a, end: b } = mapped;
    const match = this.html.range(a, b);
    if (!match) return;
    CSS.highlights.set("counterpart", new Highlight(match));
    reveal(match, document.querySelector(".text-pane"));
    return this.html.anchor(a, b);
  }
}

// The reader has no review menu or editor overlays.
window.MewEditorCore = { DocumentModel };
window.ReplacementReview = { register: () => () => {} };
window.ReviewHighlights = { create: () => ({ clearMarks() {}, dispose() {} }) };
await import("./pdfdiff/pdf-review-provider.js");
const { PdfLocator, layerFonts } = await window.PdfReviewReady;
