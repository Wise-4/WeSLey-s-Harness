import { history, historyKeymap, standardKeymap } from "@codemirror/commands";
import { commonmarkLanguage } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { exitEmptyListItem, indentListItem, newlineInMarkdown, renderMarkdown } from "./composer-markdown.js";
import "../styles/composer-markdown.css";

interface MarkdownComposerProps {
  editor: RefObject<EditorView | null>;
  text: string;
  source: boolean;
  listId?: string;
  activeOptionId?: string;
  onChange(text: string): void;
  onSelection(position: number | undefined): void;
  onFocus(focused: boolean): void;
  onComposition(composing: boolean): void;
  onKeyDown(event: KeyboardEvent, view: EditorView): boolean;
  onSubmit(): void;
}

const inputPrompt = "输入消息，@ 点名或引用文件";

function attributes(listId?: string, activeOptionId?: string) {
  return EditorView.contentAttributes.of({
    "aria-label": "发消息",
    "aria-placeholder": inputPrompt,
    "aria-autocomplete": "list",
    ...(listId && { "aria-controls": listId }),
    ...(activeOptionId && { "aria-activedescendant": activeOptionId }),
  });
}

export function MarkdownComposer(props: MarkdownComposerProps) {
  const { editor, text, source, listId, activeOptionId } = props;
  const host = useRef<HTMLDivElement>(null);
  const callbacks = useRef(props);
  useLayoutEffect(() => { callbacks.current = props; });
  const [format] = useState(() => new Compartment());
  const [accessibility] = useState(() => new Compartment());
  const [extensions] = useState(() => [
    commonmarkLanguage,
    history(),
    keymap.of([...historyKeymap, ...standardKeymap]),
    EditorView.lineWrapping,
    placeholder(inputPrompt),
    format.of(renderMarkdown),
    accessibility.of(attributes()),
    Prec.highest(EditorView.domEventHandlers({
      keydown(event, view) {
        if (view.compositionStarted || event.isComposing || event.keyCode === 229) return false;
        const { key, shiftKey, altKey } = event;
        const mod = event.ctrlKey || event.metaKey;
        if (key === "Enter" && mod && !altKey) {
          callbacks.current.onSubmit();
          return true;
        }
        if (callbacks.current.onKeyDown(event, view)) return true;
        if (key === "Enter") {
          if (!newlineInMarkdown(view, shiftKey)) callbacks.current.onSubmit();
          return true;
        }
        if (key === "Tab" && !altKey && !mod) return indentListItem(view, shiftKey);
        if (key === "Backspace" && !altKey && !mod) return exitEmptyListItem(view);
        return false;
      },
    })),
    EditorView.domEventObservers({
      compositionstart() { callbacks.current.onComposition(true); },
      compositionend() { callbacks.current.onComposition(false); },
    }),
    EditorView.updateListener.of(({ state, docChanged, selectionSet, focusChanged, view }) => {
      if (docChanged) callbacks.current.onChange(state.doc.toString());
      if (docChanged || selectionSet || focusChanged) {
        const { from, empty } = state.selection.main;
        callbacks.current.onSelection(empty ? from : undefined);
      }
      if (focusChanged) callbacks.current.onFocus(view.hasFocus);
    }),
  ]);

  useLayoutEffect(() => {
    const view = new EditorView({ parent: host.current!, doc: callbacks.current.text, extensions });
    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [editor, extensions]);

  useLayoutEffect(() => {
    const view = editor.current!;
    if (view.state.doc.eq(view.state.toText(text))) return;
    // A cleared or externally replaced draft starts a new undo history.
    view.setState(EditorState.create({ doc: text, extensions }));
    view.dispatch({ effects: [
      format.reconfigure(source ? [] : renderMarkdown),
      accessibility.reconfigure(attributes(listId, activeOptionId)),
    ] });
  }, [editor, text, extensions, format, accessibility, source, listId, activeOptionId]);

  useLayoutEffect(() => {
    editor.current!.dispatch({ effects: [
      format.reconfigure(source ? [] : renderMarkdown),
      accessibility.reconfigure(attributes(listId, activeOptionId)),
    ] });
  }, [editor, format, accessibility, source, listId, activeOptionId]);

  return <div className="mh-composer-input" ref={host} />;
}
