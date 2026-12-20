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
  if (!line) return fallback;
  const chars = Array.from(line);
  return chars.length > 96 ? chars.slice(0, 96).join("") + "…" : line;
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

const compactLimitation = /^(?:未验证|未覆盖|尚未|限制|边界|风险|待验证|未测试|未测|还[没未]|Limitations?|Unverified)/iu;

function blockLabel(text: string, block: MarkdownNode): string {
  if (block.type !== "heading" && block.type !== "paragraph") return "";
  const start = block.position?.start.offset;
  if (start === undefined) return "";
  const line = text.slice(start).split(/\r?\n/u, 1)[0] ?? "";
  const clean = line.replace(/^[#>\s]+/u, "").replace(/^\*\*(.*?)\*\*/u, "$1");
  return Array.from(clean).slice(0, 64).join("");
}

// 从 Markdown 语法树选原文块，代码、引用里的「结论」或表格不会变成答复依据。
// 选中的段落、表格与代码块保持完整，只省略非重点块，不按标点机械截断。
function remarkOverview(text: string) {
  return (root: MarkdownNode) => {
    const blocks = root.children ?? [];
    if (!blocks.length) return;
    const label = (block: MarkdownNode) => blockLabel(text, block);
    const lead = Math.max(0, blocks.findIndex(block => /^(?:结论|结果|核心发现|摘要|Summary|Conclusion)/iu.test(label(block))));
    const select = new Set<number>();
    function include(index: number) {
      if (index < 0 || index >= blocks.length) return;
      select.add(index);
      if (blocks[index]?.type === "heading" && index + 1 < blocks.length) select.add(index + 1);
    }
    include(lead);
    include(blocks.findIndex(block => block.type === "table"));
    include(blocks.findIndex(block => /^(?:依据|验证|复现|实测|回归|证据|对照|Evidence|Tests?)/iu.test(label(block))));
    include(blocks.findIndex(block => /^(?:下一步|后续建议|待决定|需要你确认|Next steps?|Decision needed)/iu.test(label(block))));
    blocks.forEach((block, index) => {
      if (compactLimitation.test(label(block))) include(index);
      if (block.type === "list") {
        const items = block.children ?? [];
        const marked = items.filter(item => item.children?.some(child => compactLimitation.test(label(child))));
        if (marked.length) {
          const kept = select.has(index) ? [...new Set([...items.slice(0, 6), ...marked])] : marked;
          blocks[index] = { ...block, children: kept };
          select.add(index);
        } else if (select.has(index) && items.length > 6) {
          blocks[index] = { ...block, children: items.slice(0, 6) };
        }
      }
      if (block.type === "definition") select.add(index);
    });
    // 首段优先，其他保留原文顺序，避免把表格放到它所属的小标题之前。
    root.children = [lead, ...[...select].filter(index => index !== lead).sort((a, b) => a - b)]
      .flatMap(index => {
        const block = blocks[index];
        return block ? [block] : [];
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
  return <Markdown skipHtml remarkPlugins={compact
      ? roles ? [remarkGfm, [remarkOverview, text], [remarkRoleMentions, roles]] : [remarkGfm, [remarkOverview, text]]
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
