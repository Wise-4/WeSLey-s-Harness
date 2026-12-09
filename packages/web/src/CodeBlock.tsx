import { isValidElement, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Check, ChevronDown, Code2, Copy } from "lucide-react";

type TokenKind = "plain" | "comment" | "string" | "number" | "keyword" | "type" | "function" | "tag" | "attr" | "variable";

interface Token { text: string; kind: TokenKind }

interface LanguageSpec {
  label: string;
  keywords: Set<string>;
  types?: Set<string>;
  literals?: Set<string>;
  comments: string[];
  extras?: string[];
  classifyColonAsAttr?: boolean;
  classifyEqualsAsAttr?: boolean;
}

const words = (value: string) => new Set(value.trim().split(/\s+/u));
const jsKeywords = words(`
  const let var function return if else for while do switch case break continue new class extends implements interface type enum
  import export from default async await try catch finally throw typeof instanceof in of delete void yield static get set
  public private protected readonly abstract declare namespace module require as satisfies keyof infer is never unknown any string
  number boolean object symbol bigint undefined null true false this super
`);
const jsTypes = words("Array Promise Record Partial Readonly Map Set WeakMap Date RegExp Error HTMLElement Element Node React JSON Math Object String Number Boolean");
const pythonKeywords = words(`
  def class return if elif else for while import from as with try except finally raise pass break continue lambda global
  nonlocal yield assert del in is not and or None True False self async await match case
`);
const goKeywords = words(`
  package import func var const type struct interface map chan go defer if else for range switch case default return break
  continue select nil true false string int int64 float64 bool byte rune error
`);
const rustKeywords = words(`
  fn let mut const static struct enum trait impl pub use mod crate self super match if else for while loop return break
  continue move async await unsafe where dyn ref as in true false Some None Ok Err
`);
const sqlKeywords = words(`
  select from where insert into update delete create table alter drop join left right inner outer on group by order having
  limit offset as and or not null is in like distinct union all values set primary key foreign references index view begin
  commit rollback
`);
const shellKeywords = words(`
  if then else elif fi for while do done case esac function in export local readonly return break continue set unset shift
  source alias echo cd pnpm npm node git pwd mkdir rm cp mv cat grep sed awk find xargs sudo
`);
const cssKeywords = words(`
  important inherit initial unset none auto flex grid block inline absolute relative fixed sticky var calc rgb rgba hsl hsla
  url transparent currentColor
`);
const yamlLiterals = words("true false null yes no on off");
const jsonLiterals = words("true false null");

const languageAliases: Record<string, string> = {
  ts: "typescript", typescript: "typescript", tsx: "tsx", js: "javascript", javascript: "javascript", jsx: "jsx",
  mjs: "javascript", cjs: "javascript", mts: "typescript", cts: "typescript",
  json: "json", jsonc: "json", css: "css", scss: "css", less: "css", html: "html", htm: "html", xml: "html",
  svg: "html", vue: "html", sh: "shell", bash: "shell", shell: "shell", zsh: "shell", fish: "shell",
  py: "python", python: "python", go: "go", rust: "rust", rs: "rust", sql: "sql", yml: "yaml", yaml: "yaml",
  md: "markdown", markdown: "markdown",
};

const languageLabels: Record<string, string> = {
  typescript: "TypeScript", tsx: "TSX", javascript: "JavaScript", jsx: "JSX", json: "JSON", css: "CSS",
  html: "HTML", shell: "Shell", python: "Python", go: "Go", rust: "Rust", sql: "SQL", yaml: "YAML", markdown: "Markdown",
};

function specFor(language: string): LanguageSpec | undefined {
  switch (language) {
    case "typescript": return { label: "TypeScript", keywords: jsKeywords, types: jsTypes, comments: ["//", "/*"], extras: ["@[A-Za-z_$][\\w$]*"] };
    case "tsx": return { label: "TSX", keywords: jsKeywords, types: jsTypes, comments: ["//", "/*"], extras: ["@[A-Za-z_$][\\w$]*"] };
    case "javascript": return { label: "JavaScript", keywords: jsKeywords, types: jsTypes, comments: ["//", "/*"] };
    case "jsx": return { label: "JSX", keywords: jsKeywords, types: jsTypes, comments: ["//", "/*"] };
    case "json": return { label: "JSON", keywords: new Set(), literals: jsonLiterals, comments: [] };
    case "css": return { label: "CSS", keywords: cssKeywords, comments: ["/*"], extras: ["@[A-Za-z-]+"], classifyColonAsAttr: true };
    case "html": return { label: "HTML", keywords: new Set(), comments: ["<!--"], extras: ["<\\/?[A-Za-z][\\w:-]*"], classifyEqualsAsAttr: true };
    case "shell": return { label: "Shell", keywords: shellKeywords, comments: ["#"], extras: ["\\$\\{?[A-Za-z_][\\w]*\\}?", "\\$[0-9@#?$!*-]"] };
    case "python": return { label: "Python", keywords: pythonKeywords, comments: ["#"] };
    case "go": return { label: "Go", keywords: goKeywords, types: words("string int int64 float64 bool byte rune error"), comments: ["//", "/*"] };
    case "rust": return { label: "Rust", keywords: rustKeywords, comments: ["//", "/*"] };
    case "sql": return { label: "SQL", keywords: sqlKeywords, comments: ["--", "/*"], classifyColonAsAttr: true };
    case "yaml": return { label: "YAML", keywords: new Set(), literals: yamlLiterals, comments: ["#"], classifyColonAsAttr: true };
    default: return undefined;
  }
}

const numberSource = String.raw`\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b`;
const identifierSource = String.raw`[A-Za-z_$][\w$]*`;
const doubleString = String.raw`"(?:\\[\s\S]|[^"\\\n])*"`;
const rustChar = String.raw`(?<![\p{L}\p{N}_])'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[nrt0\\'"])|[^'\\\r\n])'`;
const singleString = String.raw`(?<![\p{L}\p{N}_])'(?:\\[\s\S]|[^'\\\n])*'`;
const templateString = String.raw`\x60(?:\\[\s\S]|[^\x60\\])*\x60`;
const commentSources: Record<string, string> = {
  "//": String.raw`\/\/[^\n]*`,
  "/*": String.raw`\/\*[\s\S]*?\*\/`,
  "#": String.raw`#[^\n]*`,
  "--": String.raw`--[^\n]*`,
  "<!--": String.raw`<!--[\s\S]*?-->`,
};

const patternCache = new Map<string, RegExp>();

function patternFor(language: string, spec: LanguageSpec): RegExp | undefined {
  const cached = patternCache.get(language);
  if (cached) return cached;
  const comments = spec.comments.map((marker) => commentSources[marker]).filter(Boolean);
  const parts = [...comments, doubleString, language === "rust" ? rustChar : singleString, templateString, numberSource, ...(spec.extras ?? []), identifierSource];
  const pattern = new RegExp(parts.join("|"), "gu");
  patternCache.set(language, pattern);
  return pattern;
}

function classify(text: string, following: string, spec: LanguageSpec): TokenKind {
  if (spec.comments.some((marker) => text.startsWith(marker))) return "comment";
  const first = text[0];
  if (first === '"' || first === "'" || first === "`") return "string";
  if (first === "<") return "tag";
  if (first === "$" || first === "@") return "variable";
  if (/^\d/u.test(text)) return "number";
  const next = following.trimStart();
  if (spec.classifyColonAsAttr && next.startsWith(":")) return "attr";
  if (spec.classifyEqualsAsAttr && next.startsWith("=")) return "attr";
  if (spec.keywords.has(text) || spec.literals?.has(text)) return "keyword";
  if (spec.types?.has(text) || /^[A-Z][A-Za-z0-9_$]*$/u.test(text)) return "type";
  if (next.startsWith("(")) return "function";
  return "plain";
}

function tokenize(code: string, language: string, spec: LanguageSpec): Token[] {
  if (language === "markdown") return [{ text: code, kind: "plain" }];
  const pattern = patternFor(language, spec);
  if (!pattern) return [{ text: code, kind: "plain" }];
  const tokens: Token[] = [];
  let last = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(code); match; match = pattern.exec(code)) {
    const index = match.index;
    if (index > last) tokens.push({ text: code.slice(last, index), kind: "plain" });
    const text = match[0];
    tokens.push({ text, kind: classify(text, code.slice(index + text.length, index + text.length + 24), spec) });
    last = index + text.length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), kind: "plain" });
  return tokens;
}

export function plainText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(plainText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";
}

function CodeBody({ raw, language, enhanced }: { raw: string; language?: string; enhanced: boolean }) {
  const tokens = useMemo(() => {
    if (!enhanced || !language || raw.length > 24_000) return [{ text: raw, kind: "plain" as const }];
    const normalized = languageAliases[language.toLowerCase()] ?? language.toLowerCase();
    const spec = specFor(normalized);
    if (!spec) return [{ text: raw, kind: "plain" as const }];
    try {
      return tokenize(raw, normalized, spec);
    } catch {
      // 高亮失败时退回纯文本，不能让一段代码拖垮整条消息。
      return [{ text: raw, kind: "plain" as const }];
    }
  }, [raw, language, enhanced]);
  return <>{tokens.map(({ text, kind }, index) => kind === "plain"
    ? text
    : <span key={index} className={"mh-token-" + kind}>{text}</span>)}</>;
}

export function CodeBlock({ children, collapseLong = true }: { children?: ReactNode; collapseLong?: boolean }) {
  const raw = plainText(children);
  const count = raw.replace(/\r?\n$/u, "").split("\n").length;
  const className = isValidElement<{ className?: string }>(children) ? children.props.className : undefined;
  const language = /(?:^|\s)language-([\w+#.-]+)/u.exec(className ?? "")?.[1];
  const normalized = language ? languageAliases[language.toLowerCase()] ?? language.toLowerCase() : undefined;
  const [expanded, setExpanded] = useState(false);
  const [copy, setCopy] = useState<"ready" | "done" | "failed">("ready");
  // 高亮只在挂载后启用：保持 SSR/静态输出为原始文本，并避免长代码阻塞首屏。
  const [enhanced, setEnhanced] = useState(false);
  useEffect(() => setEnhanced(true), []);
  const id = useId();
  const collapsible = collapseLong && count >= 40;
  const label = normalized ? languageLabels[normalized] ?? normalized : "代码";
  return <figure className="mh-code-frame" data-collapsed={collapsible && !expanded || undefined}>
    <div className="mh-code-toolbar">
      <span><Code2 size={14} aria-hidden="true" /> {label}{collapsible && <small>{count} 行</small>}</span>
      <div>
        {collapsible && <button type="button" aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <ChevronDown size={13} aria-hidden="true" /> {expanded ? "收起代码" : "展开代码"}
        </button>}
        {raw && <button type="button" className="mh-code-copy" data-copied={copy === "done" || undefined} onClick={() => {
          if (!navigator.clipboard) { setCopy("failed"); return; }
          void navigator.clipboard.writeText(raw).then(() => {
            setCopy("done");
            window.setTimeout(() => setCopy("ready"), 1600);
          }, () => setCopy("failed"));
        }}>{copy === "done" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />} {copy === "done" ? "已复制" : copy === "failed" ? "复制失败" : "复制代码"}</button>}
      </div>
    </div>
    <pre id={id} tabIndex={0}><code className={language ? `language-${language}` : undefined}><CodeBody raw={raw} language={language} enhanced={enhanced} /></code></pre>
  </figure>;
}
