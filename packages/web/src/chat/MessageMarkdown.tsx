import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { findRoleMentions, type RoleProfile } from "@myharness/shared";
import { roleTone } from "../shared/Avatar.js";
import { CodeBlock } from "./CodeBlock.js";
import { MarkdownLink } from "./MarkdownLink.js";

const markdownPlugins = [remarkGfm];

const markdownComponents: Components = {
  a: MarkdownLink,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => <div className="mh-table-scroll"><table>{children}</table></div>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

export function firstMessageLine(text?: string, fallback = ""): string {
  if (!text) return fallback;
  const line = text.trimStart().split(/\r?\n/u, 1)[0]!
    .replace(/^[#>\s]+/u, "").replace(/\*\*|\x60/gu, "").trim();
  return !line ? fallback : line.length > 96 ? line.slice(0, 96) + "…" : line;
}

interface MarkdownNode {
  type: string;
  value?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

const literalMarkdown = new Set(["code", "inlineCode", "link", "linkReference", "image", "imageReference", "definition", "html"]);

function remarkRoleMentions(roles: ReadonlyMap<string, RoleProfile>) {
  function highlight(node: MarkdownNode): void {
    if (!node.children || literalMarkdown.has(node.type)) return;
    node.children = node.children.flatMap((child) => {
      const text = child.type === "text" ? child.value : undefined;
      if (!text) { highlight(child); return [child]; }
      let cursor = 0;
      const parts: MarkdownNode[] = [];
      for (const { handle, start, end } of findRoleMentions(text)) {
        const role = roles.get(handle);
        if (!role) continue;
        if (start > cursor) parts.push({ type: "text", value: text.slice(cursor, start) });
        parts.push({ type: "text", value: text.slice(start, end), data: {
          hName: "span", hProperties: { className: "mh-inline-mention", "data-role-tone": roleTone(role) },
        } });
        cursor = end;
      }
      if (!parts.length) return [child];
      if (cursor < text.length) parts.push({ type: "text", value: text.slice(cursor) });
      return parts;
    });
  }
  return highlight;
}

// 从 Markdown 语法树选原文块，代码、引用里的「结论」或表格不会变成答复依据。
function remarkOverview(text: string) {
  return (root: MarkdownNode) => {
    const blocks = root.children!;
    const label = (block: MarkdownNode) => {
      if (block.type !== "heading" && block.type !== "paragraph") return "";
      const start = block.position!.start.offset!;
      return text.slice(start, start + 40).replace(/^[#*\s]+/u, "");
    };
    const first = blocks.findIndex(block => /^(?:结论|结果|核心发现|摘要|Summary|Conclusion)/iu.test(label(block)));
    const select = new Set<number>();
    function include(i: number) {
      if (i < 0) return;
      select.add(i);
      if (blocks[i]?.type === "heading") select.add(i + 1);
    }
    include(Math.max(0, first));
    include(blocks.findIndex(block => block.type === "table"));
    include(blocks.findIndex(block => /^(?:依据|验证|复现|实测|回归|证据|对照|Evidence|Tests?)/iu.test(label(block))));
    include(blocks.findIndex(block => /^(?:下一步|后续建议|待决定|需要你确认|Next steps?|Decision needed)/iu.test(label(block))));
    const limitation = /^(?:未验证|未覆盖|尚未|限制|边界|风险|待验证|未测试|未测|还[没未]|Limitations?|Unverified)/iu;
    blocks.forEach((block, i) => {
      if (limitation.test(label(block))) include(i);
      if (block.type === "list") {
        const marked = block.children!.filter(item => item.children?.some(child => limitation.test(label(child))));
        if (marked.length) {
          const kept = select.has(i) ? new Set([...block.children!.slice(0, 6), ...marked]) : new Set(marked);
          blocks[i] = { ...block, children: [...kept] };
          select.add(i);
        } else if (select.has(i)) blocks[i] = { ...block, children: block.children!.slice(0, 6) };
      }
      if (block.type === "definition") select.add(i);
    });
    // 首段优先，其他保留原文顺序，避免把表格放到它所属的小标题之前。
    const lead = Math.max(0, first);
    root.children = [...select].sort((a, b) => Number(b === lead) - Number(a === lead) || a - b).flatMap(i => {
      const block = blocks[i];
      if (!block) return [];
      if (block.type === "table") return [{ ...block, children: block.children!.slice(0, 6) }];
      if (block.type === "paragraph" && block.children?.length === 1 && block.children[0]?.type === "text") {
        const value = block.children[0].value!;
        if (value.length > 350) return [{ ...block, children: [{ type: "text", value: value.slice(0, 350) + "…" }] }];
      }
      return [block];
    });
  };
}

type MarkdownProps = {
  text: string; roles?: ReadonlyMap<string, RoleProfile>; compact?: boolean;
};

const MarkdownBlock = memo(function MarkdownBlock({ text, roles, compact }: MarkdownProps) {
  // 单行纯文本无需构建语法树。可能含 Markdown、自动链接、点名或需要摘要的内容仍由原解析器处理。
  if (!compact && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ，。！？、：；（）“”‘’《》…]*$/u.test(text)) {
    return <p>{text}</p>;
  }
  return <Markdown skipHtml remarkPlugins={compact && roles ? [remarkGfm, [remarkOverview, text], [remarkRoleMentions, roles]]
      : roles ? [remarkGfm, [remarkRoleMentions, roles]] : markdownPlugins}
      components={markdownComponents}>{text}</Markdown>;
});

// 流式长文只重解析末段。以空行后的顶层正文为界，围栏、HTML、跨段引用保持整篇解析。
function streamBlocks(text: string) {
  if (text.length < 768 || /`{3,}|~{3,}|<|^\s*\[.+?\]:/mu.test(text)) return [text];
  const parts: string[] = [];
  let start = 0;
  for (const gap of text.matchAll(/\r?\n\r?\n(?=\p{L}|#{1,6}\s|\*\*\S)/gu)) {
    if (gap.index - start < 768) continue;
    parts.push(text.slice(start,gap.index));
    start = gap.index + gap[0].length;
  }
  parts.push(text.slice(start));
  return parts;
}

export const MessageMarkdown = memo(function MessageMarkdown({ text, roles, compact, live }: MarkdownProps & { live?: boolean }) {
  return <div className="mh-message-markdown">{(live ? streamBlocks(text) : [text]).map((part,index) =>
    <MarkdownBlock key={index} text={part} roles={roles} compact={compact} />)}</div>;
});
