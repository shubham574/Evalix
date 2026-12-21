/**
 * PDF text extraction on pdf-parse's bundled pdf.js build, with the same result shape as
 * pdf-parse ({ numpages, numrender, text }).
 *
 * Why not call pdf-parse itself: it hands pdf.js the Node Buffer as-is, and that pdf.js build
 * does not reliably recognise a Buffer as raw data, so valid PDFs intermittently fail with
 * "bad XRef entry" / "Illegal character" depending on process state. Passing a plain,
 * standalone Uint8Array copy is what pdf.js expects and parses them correctly.
 */
const PDFJS = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');

PDFJS.disableWorker = true;

const defaultPageRender = async (pageData) => {
  const content = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
  let lastY;
  let text = '';
  for (const item of content.items) {
    text += lastY === item.transform[5] || lastY === undefined ? item.str : `\n${item.str}`;
    lastY = item.transform[5];
  }
  return text;
};

const extractPdf = async (buffer, { pagerender = defaultPageRender, max = 0 } = {}) => {
  const data = new Uint8Array(buffer.length);
  data.set(buffer);
  const doc = await PDFJS.getDocument({ data });
  try {
    const limit = max > 0 ? Math.min(max, doc.numPages) : doc.numPages;
    let text = '';
    for (let i = 1; i <= limit; i++) {
      // A page that fails to render contributes no text, as in pdf-parse.
      const pageText = await doc.getPage(i).then(pagerender).catch(() => '');
      text += `\n\n${pageText}`;
    }
    return { numpages: doc.numPages, numrender: limit, text };
  } finally {
    doc.destroy();
  }
};

module.exports = { extractPdf };
