import { useCallback, useEffect, useMemo, useRef } from "react";
import { Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";

import { extensions, type Env } from "@/components/editor/extensions";
import { ImageBubble } from "@/components/editor/ImageBubble";
import { LinkBubble } from "@/components/editor/LinkBubble";
import { slashKey, type SlashItem } from "@/components/editor/SlashMenu";
import { keeper } from "@/components/editor/stable";
import type { UploadFunction } from "@/components/tiptap-node/image-upload-node";
import { resolveLink } from "@/lib/links";

import "@/components/tiptap-node/blockquote-node/blockquote-node.scss";
import "@/components/tiptap-node/code-block-node/code-block-node.scss";
import "@/components/tiptap-node/horizontal-rule-node/horizontal-rule-node.scss";
import "@/components/tiptap-node/list-node/list-node.scss";
import "@/components/tiptap-node/image-node/image-node.scss";
import "@/components/tiptap-node/heading-node/heading-node.scss";
import "@/components/tiptap-node/paragraph-node/paragraph-node.scss";

interface Props {
  value: string;
  onChange: (markdown: string) => void;
  /** What an empty document, and an empty line in one, say. */
  placeholder: { empty: string; line: string };
  /** base is the item's own address, which its images are named relative to. */
  base?: string;
  /** home is the path the site is previewed at, which images named from its root are under. */
  home?: string;
  slash: SlashItem[];
  labels: { slashEmpty: string; plain: string; language: string };
  /** upload stores a dropped, pasted or picked file and resolves to the link that reaches it. */
  upload: UploadFunction;
  /** onUploadError hears of a file refused before it was sent, too large or one too many. */
  onUploadError: (message: string) => void;
  /** onExitTop is up from the first line, which leaves the body for what is above it. */
  onExitTop?: () => void;
  onReady?: (editor: Editor | null) => void;
  /** editable is false on a server that takes no changes, where the body is only read. */
  editable?: boolean;
}

/** alt is a file's name without its extension, which is the best guess there is. */
const altOf = (file: File) => file.name.replace(/\.[^.]+$/, "");

/** isVideo says the file is one the video plugin plays, by type or by name. */
const isVideo = (file: File) =>
  file.type.startsWith("video/") || /\.(?:mp4|webm|ogg)$/i.test(file.name);

/** A site the video plugin plays with a player of its own. */
const playerSite = /^(?:[a-z0-9-]+\.)*(?:bilibili\.com|b23\.tv|youtube\.com|youtube-nocookie\.com)$/;

/**
 * The address a paste is, when the whole paste is a video's: a file of the
 * site's own, or a page the plugin plays. A wordy paste, or an address of
 * another kind, is left to the editor.
 */
const pastedVideo = (text: string) => {
  const pasted = text.trim().replace(/^\[[^\]]*\]\((\S+)\)$/, "$1");
  if (!pasted || /\s/.test(pasted)) return "";
  if (/\.(?:mp4|webm|ogg)(?:[?#]\S*)?$/i.test(pasted)) return pasted;
  try {
    return playerSite.test(new URL(pasted).hostname) ? pasted : "";
  } catch {
    return "";
  }
};

/**
 * A video stands alone in its paragraph: that is the only place the build
 * turns the link into a player, and a link inside a sentence stays prose.
 * Inserted as a block, it splits the paragraph the caret is in, so the link
 * ends up on a line of its own however it was pasted.
 */
const videoParagraph = (href: string, text = href) => ({
  type: "paragraph",
  content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }],
});

/**
 * caretAt is where the browser's own caret is, in document positions. A paste
 * event is read against the selection ProseMirror last took from the DOM, and
 * that one can lag behind the caret the reader is looking at.
 */
const caretAt = (view: EditorView) => {
  const selection = window.getSelection();
  if (!selection?.anchorNode || !view.dom.contains(selection.anchorNode)) return null;
  try {
    return view.posAtDOM(selection.anchorNode, selection.anchorOffset);
  } catch {
    return null;
  }
};

/**
 * The body as formatted text, over Tiptap and its Simple Editor template.
 *
 * Markdown goes in and markdown comes out: the document model is
 * ProseMirror's, but what is stored is what a build reads. Nothing is
 * serialized until the author changes something, so opening a file and
 * closing it again leaves its bytes alone, and then only the blocks that
 * changed are written anew.
 */
export function RichEditor({
  value,
  onChange,
  placeholder,
  base,
  home,
  slash,
  labels,
  upload,
  onUploadError,
  onExitTop,
  onReady,
  editable = true,
}: Props) {
  // Read through a ref so the extensions, built once, always see the latest.
  const current = { placeholder, base, home, slash, labels, upload, onUploadError, onChange, onExitTop, onReady };
  const latest = useRef(current);
  latest.current = current;

  const instance = useRef<Editor | null>(null);
  // The last markdown handed out, which is what a value prop is compared against.
  const emitted = useRef(value);
  // keep writes the blocks an edit left alone as the body has them.
  const keep = useRef<(fresh: string) => string>((fresh) => fresh);
  const follow = (editor: Editor, markdown: string) => {
    const md = editor.markdown;
    keep.current = md
      ? keeper(
          (text) => md.instance.lexer(text),
          (text) => md.serialize(md.parse(text)),
          markdown,
          editor.getMarkdown(),
        )
      : (fresh) => fresh;
  };

  const env = useMemo<Env>(
    () => ({
      base: () => latest.current.base,
      home: () => latest.current.home ?? "/",
      placeholder: (kind) => latest.current.placeholder[kind],
      slash: () => latest.current.slash,
      labels: () => latest.current.labels,
      upload: (file, onProgress, signal) => latest.current.upload(file, onProgress, signal),
      onUploadError: (error) => latest.current.onUploadError(error.message),
    }),
    [],
  );

  const insert = (files: File[], at?: number) => {
    for (const file of files) {
      latest.current
        .upload(file)
        .then((src) => {
          const editor = instance.current;
          if (!editor) return;
          // A video is a link on a line of its own, which the build turns
          // into a player; an image is the picture itself.
          const node = isVideo(file)
            ? videoParagraph(src, file.name)
            : { type: "image", attrs: { src, alt: altOf(file) } };
          if (at === undefined) editor.chain().focus().insertContent(node).run();
          else editor.chain().focus().insertContentAt(at, node).run();
        })
        // The page has already said what went wrong.
        .catch(() => undefined);
    }
  };

  const editor = useEditor({
    extensions: useMemo(() => extensions(env), [env]),
    content: value,
    contentType: "markdown",
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: "simple-editor", spellcheck: "true" },
      handleDrop: (view, event, _slice, moved) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (moved || files.length === 0) return false;
        event.preventDefault();
        insert(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
        return true;
      },
      handleKeyDown: (view, event) => {
        const { onExitTop } = latest.current;
        if (!onExitTop || event.key !== "ArrowUp") return false;
        if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
        // The menu a "/" opened moves through its items with the same key.
        const { selection, doc } = view.state;
        if (!selection.empty || slashKey.getState(view.state)?.active) return false;
        const first = selection.$from.parent === Selection.atStart(doc).$from.parent;
        if (!first || !view.endOfTextblock("up")) return false;
        onExitTop();
        return true;
      },
      handlePaste: (view, event) => {
        const clipboard = event.clipboardData;
        if (!clipboard) return false;
        const at = caretAt(view) ?? view.state.selection.from;
        const files = Array.from(clipboard.files).filter(
          (file) => file.type.startsWith("image/") || isVideo(file),
        );
        if (files.length > 0) {
          event.preventDefault();
          insert(files, at);
          return true;
        }
        // An address pasted as text goes on a line of its own, where the
        // build can turn it into a player. Inside a sentence it never would.
        const address = pastedVideo(clipboard.getData("text/plain"));
        if (!address) return false;
        event.preventDefault();
        instance.current?.chain().insertContentAt(at, videoParagraph(address)).run();
        return true;
      },
    },
    onUpdate: ({ editor, transaction }) => {
      // A plugin tidying the document on its own is not an edit: StarterKit
      // appends an empty paragraph to a body that does not end in one on the
      // first click, and that alone must not mark the item changed.
      if (!transaction.docChanged) return;
      emitted.current = keep.current(editor.getMarkdown());
      latest.current.onChange(emitted.current);
    },
  });

  useEffect(() => {
    editor.setEditable(editable, false);
  }, [editor, editable]);

  useEffect(() => {
    instance.current = editor;
    follow(editor, emitted.current);
    latest.current.onReady?.(editor);
    return () => {
      instance.current = null;
      latest.current.onReady?.(null);
    };
  }, [editor]);

  // Replaced only when it differs, so typing never moves the cursor. A
  // difference of surrounding blank lines is the store's own tidying of what
  // was just sent, not a new document.
  useEffect(() => {
    if (value === emitted.current) return;
    if (value.trim() === emitted.current.trim()) {
      emitted.current = value;
      return;
    }
    emitted.current = value;
    editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false });
    follow(editor, value);
  }, [editor, value]);

  const resolveUrl = useCallback((url: string) => resolveLink(url, base, home), [base, home]);

  return (
    <>
      <EditorContent editor={editor} role="presentation" className="simple-editor-content" />
      <ImageBubble editor={editor} />
      <LinkBubble editor={editor} resolveUrl={resolveUrl} />
    </>
  );
}
