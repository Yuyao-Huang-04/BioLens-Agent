"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cleanLatexNotation } from "@/lib/text-sanitize";

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h2 className="font-editorial mt-4 mb-2 text-lg font-semibold tracking-tight text-[#1B241E]">{children}</h2>
  ),
  h2: ({ children }) => (
    <h2 className="font-editorial mt-4 mb-2 text-[17px] font-semibold tracking-tight text-[#1B241E]">{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 className="font-editorial mt-4 mb-2 text-[16px] font-semibold tracking-tight text-[#1B241E]">{children}</h3>
  ),
  p: ({ children }) => (
    <p className="my-2.5 text-[14px] leading-[1.75] text-[#2D3830]">{children}</p>
  ),
  strong: ({ children }) => (
    <strong className="font-semibold text-[#1B241E]">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="font-serif-latin italic text-[#36433A]">{children}</em>
  ),
  code: ({ children, className }) => (
    <code className={"rounded-md bg-[#F4F3EE] px-1.5 py-0.5 text-[0.86em] text-[#1E4D36] " + (className ?? "")}>{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="my-3 max-w-full overflow-x-auto rounded-xl bg-[#F4F3EE] p-3.5 text-[13px] leading-relaxed [&>code]:block [&>code]:rounded-none [&>code]:bg-transparent [&>code]:p-0">{children}</pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 rounded-r-xl border-l-2 border-[#9A5B13]/50 bg-[#FFFAEB] px-3.5 py-2.5 text-[13.5px] leading-[1.7] text-[#5C3A10] [&>p]:my-1 [&>p]:text-inherit">{children}</blockquote>
  ),
  ul: ({ children }) => (
    <ul className="my-2.5 list-disc space-y-1.5 pl-5 text-[14px] leading-[1.75] text-[#2D3830] marker:text-[#8C968E]">{children}</ul>
  ),
  ol: ({ children, start }) => (
    <ol start={start} className="my-2.5 list-decimal space-y-1.5 pl-5 text-[14px] leading-[1.75] text-[#2D3830] marker:text-[#8C968E]">{children}</ol>
  ),
  hr: () => <hr className="my-4 border-[#EFECE6]" />,
  a: ({ children, href, title }) => (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer" className="text-[#1E4D36] underline decoration-[#1E4D36]/35 underline-offset-2 hover:decoration-[#1E4D36]">{children}</a>
  ),
  table: ({ children }) => (
    <div role="region" aria-label="数据表格，可左右滚动" tabIndex={0} className="my-3 max-w-full overflow-x-auto rounded-xl border border-[#E8E6DF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E4D36]">
      <table className="w-full min-w-[28rem] border-collapse text-left text-[13px] leading-[1.7]">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[#DCE5DD] bg-[#EFF4F0]">{children}</thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-[#E8E6DF]">{children}</tbody>
  ),
  tr: ({ children }) => <tr className="even:bg-[#FAF9F6]">{children}</tr>,
  th: ({ children, align, style }) => (
    <th scope="col" align={align} style={style} className="min-w-[7rem] px-3 py-2.5 align-top font-semibold text-[#1E4D36]">{children}</th>
  ),
  td: ({ children, align, style }) => (
    <td align={align} style={style} className="min-w-[7rem] px-3 py-2.5 align-top text-[#2D3830]">{children}</td>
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
