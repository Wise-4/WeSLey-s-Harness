import { insertNewline, insertNewlineKeepIndent, isolateHistory } from "@codemirror/commands";
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";

function contextAt(state: EditorState, position: number, names: readonly string[]) {
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(position, side); node; node = node.parent) {
      if (names.includes(node.name)) return node;
    }
  }
}

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

export function newlineInMarkdown(view: EditorView, soft: boolean) {
  const { state } = view;
  const { from } = state.selection.main;
  const context = contextAt(state, from, ["FencedCode", "CodeBlock", "ListItem", "Blockquote"]);
  if (context?.name === "FencedCode" || context?.name === "CodeBlock") {
    const closing = context.name === "FencedCode" && context.lastChild?.name === "CodeMark" &&
      context.lastChild.from !== context.firstChild?.from && state.doc.lineAt(context.lastChild.from).from === state.doc.lineAt(from).from;
    return closing ? insertNewline(view) : insertNewlineKeepIndent(view);
  }
  if (context && !soft && continueMarkup(view)) return true;
  return context || soft ? insertNewline(view) : false;
}

export function exitEmptyListItem(view: EditorView) {
  const { state } = view;
  const { empty, from } = state.selection.main;
  if (!empty) return false;
  const mark = contextAt(state, from, ["ListItem"])?.getChild("ListMark");
  const line = state.doc.lineAt(from);
  if (!mark || mark.from < line.from || from < mark.to || state.sliceDoc(mark.to, line.to).trim()) return false;
  view.dispatch({ changes: { from: mark.from, to: line.to }, selection: { anchor: mark.from },
    userEvent: "delete.backward", annotations: isolateHistory.of("full") });
  return true;
}

function markerPadding(state: EditorState, end: number) {
  const spaces = /^ +/.exec(state.sliceDoc(end, state.doc.lineAt(end).to))?.[0].length ?? 0;
  return spaces <= 4 ? Math.max(spaces, 1) : 1;
}

export function indentListItem(view: EditorView, outdent: boolean) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const item = contextAt(state, from, ["ListItem"]);
  const mark = item?.getChild("ListMark");
  if (!item || !mark || to > item.to) return false;
  const parent = item.parent?.parent;
  const neighbor = outdent ? (parent?.name === "ListItem" ? parent : undefined) : item.prevSibling;
  const target = neighbor?.getChild("ListMark");
  if (!target) return false;
  const first = state.doc.lineAt(mark.from);
  const targetLine = state.doc.lineAt(target.from);
  // These offsets are Markdown columns for space-indented lists.
  if (!/^ *$/.test(state.sliceDoc(first.from, mark.from)) || !/^ *$/.test(state.sliceDoc(targetLine.from, target.from))) return false;
  const oldIndent = mark.from - first.from;
  const newIndent = target.from - targetLine.from + (outdent ? 0 : target.to - target.from + markerPadding(state, target.to));
  const delta = newIndent - oldIndent;
  if (outdent ? delta >= 0 : delta <= 0) return false;

  const oldMarker = state.sliceDoc(mark.from, mark.to);
  const parentMarker = state.sliceDoc(target.from, target.to);
  const nextNumber = Number.parseInt(parentMarker, 10) + 1;
  const marker = /^\d/.test(oldMarker)
    ? outdent && Number.isFinite(nextNumber) ? String(nextNumber) + parentMarker.at(-1) : "1" + oldMarker.at(-1)
    : oldMarker;
  const changes = [{ from: first.from, to: mark.to, insert: " ".repeat(newIndent) + marker }];
  const last = state.doc.lineAt(item.to);
  for (let number = first.number + 1; number <= last.number; number++) {
    const line = state.doc.line(number);
    const indentation = /^ */.exec(line.text)![0].length;
    if (!line.text.trim() || (delta < 0 && indentation < oldIndent)) continue;
    changes.push(delta > 0
      ? { from: line.from, to: line.from, insert: " ".repeat(delta) }
      : { from: line.from, to: line.from - delta, insert: "" });
  }
  view.dispatch({ changes, scrollIntoView: true, userEvent: "input", annotations: isolateHistory.of("full") });
  return true;
}

class ListMarker extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(other: ListMarker) { return this.label === other.label; }
  toDOM(view: EditorView) {
    const marker = view.dom.ownerDocument.createElement("span");
    marker.className = "mh-md-list-marker";
    marker.textContent = this.label;
    return marker;
  }
}

const hideMarkup = Decoration.replace({});
const strong = Decoration.mark({ tagName: "strong" });
const inlineCode = Decoration.mark({ tagName: "code", class: "mh-md-inline-code" });
const quote = Decoration.line({ class: "mh-md-quote" });
const code = Decoration.line({ class: "mh-md-code" });
const fence = Decoration.line({ class: "mh-md-code mh-md-fence" });

function decorations(view: EditorView) {
  const { state } = view;
  const visible = view.viewport;
  const ranges: Range<Decoration>[] = [];
  const numbered = new Map<number, number>();

  syntaxTree(state).iterate({
    // Start at the document's beginning so visible ordered items have their actual ordinal.
    to: visible.to,
    enter(node) {
      if (node.name === "ListMark") {
        const list = node.node.parent!.parent!;
        const line = state.doc.lineAt(node.from);
        if (node.to === line.to || !/^[ \t]/.test(state.sliceDoc(node.to, node.to + 1))) return;
        let label = "\u2022";
        if (list.name === "OrderedList") {
          const value = numbered.get(list.from) ?? Number.parseInt(state.sliceDoc(node.from, node.to), 10);
          numbered.set(list.from, value + 1);
          label = `${value}.`;
        }
        if (node.to > visible.from) {
          ranges.push(Decoration.replace({ widget: new ListMarker(label) }).range(node.from, node.to));
        }
      } else if (node.to >= visible.from) {
        if (node.name === "StrongEmphasis" || node.name === "InlineCode") {
          const format = node.name === "StrongEmphasis" ? strong : inlineCode;
          const { firstChild, lastChild } = node.node;
          ranges.push(format.range(firstChild!.to, lastChild!.from),
            hideMarkup.range(firstChild!.from, firstChild!.to), hideMarkup.range(lastChild!.from, lastChild!.to));
        } else if (node.name === "QuoteMark") {
          const line = state.doc.lineAt(node.from);
          if (/^ *$/.test(state.sliceDoc(line.from, node.from))) ranges.push(quote.range(line.from));
          const to = state.sliceDoc(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          ranges.push(hideMarkup.range(node.from, to));
        } else if (node.name === "FencedCode") {
          const first = state.doc.lineAt(node.from);
          const last = state.doc.lineAt(node.to);
          const start = state.doc.lineAt(Math.max(node.from, visible.from));
          const closing = node.node.lastChild?.name === "CodeMark" && node.node.lastChild.from !== node.node.firstChild?.from;
          for (let number = start.number; number <= last.number; number++) {
            const line = state.doc.line(number);
            if (line.from > visible.to) break;
            ranges.push((number === first.number || closing && number === last.number ? fence : code).range(line.from));
          }
        }
      }
    },
  });
  return Decoration.set(ranges, true);
}

export const renderMarkdown = ViewPlugin.fromClass(class {
  decorations = Decoration.none;
  atomic = Decoration.none;
  constructor(view: EditorView) { this.render(view); }
  update({ view, docChanged, viewportChanged, startState, state }: ViewUpdate) {
    if (docChanged || viewportChanged || syntaxTree(startState) !== syntaxTree(state)) this.render(view);
  }
  render(view: EditorView) {
    this.decorations = decorations(view);
    this.atomic = this.decorations.update({ filter: (_from, _to, value) => value === hideMarkup || value.spec.widget instanceof ListMarker });
  }
}, {
  decorations: (plugin) => plugin.decorations,
  provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)!.atomic),
});
