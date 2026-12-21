import React from 'react';
import { cn } from '@/lib/utils';

/**
 * The rebuilt resume as a document. The rewrite comes back as ATS-safe plain text (UPPERCASE
 * headings, "- " bullets, "Title, Company | Dates" entry lines), so it is parsed into blocks once
 * and rendered twice: as a paper preview here, and as standalone HTML for PDF / Word export.
 */

const HEADING = /^[A-Z][A-Z0-9 &/+,.'()-]{2,44}$/;
const BULLET = /^[-•*▪]\s+/;
const PLACEHOLDER = /(\[[^\]\n]{1,60}\])/g;
const IS_PLACEHOLDER = /^\[[^\]\n]{1,60}\]$/;

export const parseResume = (text) => {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim());
  const blocks = [];
  let seenName = false;
  let seenContact = false;
  for (const line of lines) {
    if (!line) continue;
    if (!seenName) {
      blocks.push({ type: 'name', text: line });
      seenName = true;
      continue;
    }
    if (!seenContact && blocks.length === 1 && !HEADING.test(line)) {
      blocks.push({ type: 'contact', text: line });
      seenContact = true;
      continue;
    }
    if (HEADING.test(line) && /[A-Z]{3}/.test(line)) {
      blocks.push({ type: 'heading', text: line });
    } else if (BULLET.test(line)) {
      blocks.push({ type: 'bullet', text: line.replace(BULLET, '') });
    } else if (/\s\|\s/.test(line) && line.length < 140) {
      const at = line.lastIndexOf(' | ');
      blocks.push({ type: 'entry', text: line.slice(0, at), meta: line.slice(at + 3) });
    } else {
      blocks.push({ type: 'para', text: line });
    }
  }
  return blocks;
};

/** Text with [placeholders] marked so they are hard to miss. */
const Marked = ({ text }) =>
  String(text)
    .split(PLACEHOLDER)
    .map((part, i) =>
      IS_PLACEHOLDER.test(part) ? (
        <mark key={i} className="rounded bg-[#FFE7A3] px-1 text-[#6B4A00]">{part}</mark>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      )
    );

/** Groups consecutive bullets so they render as one list. */
const group = (blocks) => {
  const out = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (b.type === 'bullet' && last?.type === 'list') last.items.push(b.text);
    else if (b.type === 'bullet') out.push({ type: 'list', items: [b.text] });
    else out.push(b);
  }
  return out;
};

export const ResumePaper = ({ text, className }) => {
  const blocks = group(parseResume(text));
  return (
    <article
      className={cn(
        'mx-auto w-full max-w-[820px] rounded-[6px] bg-[#FDFDFB] px-7 py-9 text-[#1b2326] shadow-[0_40px_80px_-30px_rgba(0,10,14,0.8),0_0_0_1px_rgba(255,255,255,0.6)] sm:px-14 sm:py-14',
        className
      )}
    >
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'name':
            return (
              <h1 key={i} className="font-display text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#0B2E35] sm:text-[34px]">
                <Marked text={b.text} />
              </h1>
            );
          case 'contact':
            return (
              <p key={i} className="mt-1.5 break-words text-[13px] text-[#4a5a5e]">
                <Marked text={b.text} />
              </p>
            );
          case 'heading':
            return (
              <h2 key={i} className="mb-2 mt-7 border-b border-[#0B4A55]/20 pb-1.5 font-mono text-[11.5px] font-semibold uppercase tracking-[0.18em] text-[#0B4A55]">
                {b.text}
              </h2>
            );
          case 'entry':
            return (
              <div key={i} className="mt-3 flex flex-wrap items-baseline justify-between gap-x-4">
                <p className="text-[14.5px] font-semibold text-[#14262a]"><Marked text={b.text} /></p>
                <p className="text-[12.5px] text-[#5b6b6f]"><Marked text={b.meta} /></p>
              </div>
            );
          case 'list':
            return (
              <ul key={i} className="mt-1.5 list-disc space-y-1 pl-5 marker:text-[#0B4A55]/60">
                {b.items.map((item, j) => (
                  <li key={j} className="text-[13.5px] leading-[1.6] text-[#26363a]"><Marked text={item} /></li>
                ))}
              </ul>
            );
          default:
            return (
              <p key={i} className="mt-1.5 text-[13.5px] leading-[1.65] text-[#26363a]"><Marked text={b.text} /></p>
            );
        }
      })}
    </article>
  );
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A standalone, print-ready HTML document for the resume (used for PDF and Word export). */
export const resumeToHtml = (text, title = 'Resume') => {
  const body = group(parseResume(text))
    .map((b) => {
      if (b.type === 'name') return `<h1>${esc(b.text)}</h1>`;
      if (b.type === 'contact') return `<p class="contact">${esc(b.text)}</p>`;
      if (b.type === 'heading') return `<h2>${esc(b.text)}</h2>`;
      if (b.type === 'entry') return `<p class="entry"><b>${esc(b.text)}</b><span>${esc(b.meta)}</span></p>`;
      if (b.type === 'list') return `<ul>${b.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
      return `<p>${esc(b.text)}</p>`;
    })
    .join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page { size: A4; margin: 16mm 16mm; }
body { font-family: Calibri, Arial, Helvetica, sans-serif; color: #1b2326; font-size: 10.5pt; line-height: 1.45; max-width: 780px; margin: 0 auto; }
h1 { font-size: 22pt; margin: 0 0 2pt; color: #0B2E35; }
.contact { color: #4a5a5e; font-size: 9.5pt; margin: 0 0 6pt; }
h2 { font-size: 10pt; letter-spacing: 1.5pt; text-transform: uppercase; color: #0B4A55; border-bottom: 1px solid #c9d6d8; padding-bottom: 2pt; margin: 14pt 0 5pt; }
.entry { display: flex; justify-content: space-between; gap: 12pt; margin: 7pt 0 2pt; }
.entry span { color: #5b6b6f; font-size: 9.5pt; white-space: nowrap; }
ul { margin: 2pt 0 4pt 16pt; padding: 0; } li { margin: 1.5pt 0; }
p { margin: 3pt 0; }
</style></head><body>${body}</body></html>`;
};
