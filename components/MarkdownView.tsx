"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cleanLatexNotation } from "@/lib/text-sanitize";

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h2 className="font-editorial mt-4 mb-2 text-lg font-semibold tracking-tight text-ink">{children}</h2>
  ),
  h2: ({ children }) => (
    <h2 className="font-editorial mt-4 mb-2 text-[17px] font-semibold tracking-tight text-ink">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="font-editorial mt-4 mb-2 text-[16px] font-semibold tracking-tight text-ink">{children}</h3>
  ),
  p: ({ children }) => (
    <p className="my-2.5 text-[14px] leading-[1.75] text-body">{children}</p>
  ),
  strong: ({ children }) => (
    <strong className="font-semibold text-ink">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="font-serif-latin italic text-body">{children}</em>
  ),
  code: ({ children, className }) => (
    <code className={"rounded-md bg-muted px-1.5 py-0.5 text-[0.86em] text-pine " + (className ?? "")}>{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="my-3 max-w-full overflow-x-auto rounded-xl bg-muted p-3.5 text-[13px] leading-relaxed [&>code]:block [&>code]:rounded-none [&>code]:bg-transparent [&>code]:p-0">{children}</pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 rounded-r-xl border-l-2 border-caution/50 bg-caution-soft px-3.5 py-2.5 text-[13.5px] leading-[1.7] text-caution-ink [&>p]:my-1 [&>p]:text-inherit">{children}</blockquote>
  ),
  ul: ({ children }) => (
    <ul className="my-2.5 list-disc space-y-1.5 pl-5 text-[14px] leading-[1.75] text-body marker:text-caption">{children}</ul>
  ),
  ol: ({ children, start }) => (
    <ol start={start} className="my-2.5 list-decimal space-y-1.5 pl-5 text-[14px] leading-[1.75] text-body marker:text-caption">{children}</ol>
  ),
  hr: () => <hr className="my-4 border-rule" />,
  a: ({ children, href, title }) => (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer" className="text-pine underline decoration-pine/35 underline-offset-2 hover:decoration-pine">{children}</a>
  ),
  table: ({ children }) => (
    <div role="region" aria-label="数据表格，可左右滚动" tabIndex={0} className="my-3 max-w-full overflow-x-auto rounded-xl border border-line focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine">
      <table className="w-full min-w-[28rem] border-collapse text-left text-[13px] leading-[1.7]">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-line bg-mint">{children}</thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-line">{children}</tbody>
  ),
  tr: ({ children }) => <tr className="even:bg-canvas">{children}</tr>,
  th: ({ children, align, style }) => (
    <th scope="col" align={align} style={style} className="min-w-[7rem] px-3 py-2.5 align-top font-semibold text-pine">{children}</th>
  ),
  td: ({ children, align, style }) => (
    <td align={align} style={style} className="min-w-[7rem] px-3 py-2.5 align-top text-body">{children}</td>
  ),
};

export function MarkdownView({
  content,
  className = "",
}: {
  content: string;
  className?: string;
}) {
  return (
    <div className={"min-w-0 max-w-full break-words [&_img]:h-auto [&_img]:max-w-full " + className}>
      {/* Single tildes denote ranges (100~130 cm); only ~~text~~ is deletion. */}
      <ReactMarkdown remarkPlugins={[[remarkGfm, { singleTilde: false }]]} components={markdownComponents} skipHtml>
        {cleanLatexNotation(content)}
      </ReactMarkdown>
    </div>
  );
}
