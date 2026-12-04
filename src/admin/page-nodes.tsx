import { Extension, Node, type NodeViewProps } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { createContext, useContext } from "react";

import { FileThumb } from "./FileThumb";
import { MediaPicker } from "./MediaPicker";
import { TypeAhead } from "./TypeAhead";
import { folderPathById, folderPickerItems, folderSubtreeIds } from "./folder-items";
import type { SiteFile } from "./WebsiteFiles";
import { DOCUMENTS_KEY, imageSrc, type LinkablePage } from "../lib/page-nodes";
import { FIGURE_KINDS, FIGURE_LABELS, TEASER_DEFAULT, TEASER_MAX, TEASER_MIN, type FigureKind } from "../lib/page-body";
import { CONTACT_RECIPIENTS, isRecipientKey, type RecipientKey } from "../lib/contact-topics";
import { fileSize, isPictureType, type SiteFolderRow } from "../lib/site-files";
import { inputRowCls } from "./field-styles";
import {
  BUTTON_VARIANTS,
  BUTTON_VARIANT_LABELS,
  EMBED_GROUPS,
  EMBED_KINDS,
  EMBED_LABELS,
  IMAGE_ACCEPT,
  IMAGE_LIMIT_TEXT,
  isSafeLinkUrl,
  isUuid,
  type ButtonVariant,
  type EmbedKind,
} from "../lib/site-blocks";

/**
 * THE THINGS A PAGE CAN HOLD THAT ARE NOT WORDS.
 *
 * A page is one WYSIWYG body, so everything a rich-text editor does
 * natively — headings, paragraphs, lists, links, emphasis — is just typing.
 * The only placed objects are what CANNOT be text, and the line is
 * static versus dynamic rather than structure versus content:
 *
 *   picture, callout   static. They are in the body because they have a shape,
 *                      not because they are computed.
 *   documents list     a LIVE QUERY. Put a policy in the library and it appears
 *                      on the page. Turn it into text and the feature is gone.
 *   form embed         a form with client behaviour. Not paste-able HTML.
 *   live number        counted when the page is served.
 *
 * 🛑 EVERY parseHTML/renderHTML PAIR HERE MUST ROUND-TRIP EXACTLY. Stored HTML →
 * editor → stored HTML has to come back byte-identical, because the editor
 * re-serialises the whole body on the first keystroke. A lossy pair rewrites the
 * Society's page a little more every time somebody opens it, and nothing tells
 * them. `tests/unit/page-node-roundtrip.test.ts` pins each one against the real
 * schema, not against a description of it.
 *
 * 🛑 AND THE SANITISER IS WIDER THAN THIS SCHEMA, ON PURPOSE. It is the backstop
 * for pasted and imported markup, so it allows tags the editor cannot produce
 * (h4–h6, small, mark, sup, sub, q, cite, pre). Anything allowed by BOTH has to
 * be styled in `.prose-page`, or the office can make a page that renders at browser
 * defaults. Widening the editor into an unstyled tag is the mistake to avoid.
 */

// ── What the node views need, without a second fetch ────────────────────────
//
// The libraries are loaded ONCE by PageEditor and handed down. Node views are
// rendered through EditorContent's portals, so React context reaches them.
export type PageMedia = {
  /** ONE library — a picture is a kind of file, so both node views read the
   *  same list and filter it. */
  files: SiteFile[];
  folders: SiteFolderRow[];
  /** Every page a button may point at. The toolbar's internal-link picker reads
   *  the same list, so a button and a prose link cannot offer different sites. */
  pages: LinkablePage[];
  uploadImage: (file: File) => Promise<{ id: string; label: string } | null>;
};

/**
 * What the EDITOR'S OWNER supplies: the libraries, without the page list.
 *
 * The pages come from the toolbar's own prop and are merged in by `RichText`,
 * so there is one list behind the internal-link picker and the button's page
 * picker rather than two that can be passed different values.
 */
export type PageLibrary = Omit<PageMedia, "pages">;

export const PageMediaContext = createContext<PageMedia>({ files: [], folders: [], pages: [], uploadImage: async () => null });

const label = "kicker text-foreground-subtle";

/**
 * 🛑 ONE CLASS STRING FOR EVERY CONTROL INSIDE A BLOCK: a field in a row
 * (`inputRowCls`), 32px with a mouse and 44px otherwise (§61). A block's settings
 * are the only way to change what it shows, so they are as tappable as
 * anything on the screen.
 *
 * Width stays at the call site: `w-72` for a chooser of long names, `w-24` for a
 * count.
 *
 * `max-w-full` because those widths are DESKTOP widths: `w-72` is 288px, and
 * inside a block frame inside the editor's own padding it would poke out
 * through the right-hand border of the panel at 390px, without the page itself
 * ever side-scrolling.
 */
const control = `${inputRowCls} max-w-full text-ui-sm`;
const input = `w-full ${control}`;

/**
 * The ✕ that takes a block out again — the block chrome's one control.
 *
 * `min-w-11` as well as `min-h-11`: it is an icon with no label, so the text
 * that would otherwise give it width is a single glyph. Same shape as the
 * toolbar buttons in `rich-text-shared.ts`.
 */
const removeBtn =
  "inline-flex items-center justify-center px-1.5 text-ui-xs text-foreground-subtle hover:text-bad min-h-11 pointer-fine:min-h-auto min-w-11 pointer-fine:min-w-auto";

/**
 * One frame round a placed object: what it is, and how to take it out again.
 *
 * A placed object needs a name because you cannot always see what it is — a
 * documents list shows files that come from somewhere else, and an embed shows
 * nothing at all until the page is served. And it needs a remove button because
 * an atom in the middle of a document is otherwise deleted by selecting exactly
 * it, which is a thing you have to already know how to do.
 */
function NodeChrome({ name, onRemove, children }: { name: string; onRemove: () => void; children?: React.ReactNode }) {
  return (
    <NodeViewWrapper className="my-4 border border-border" contentEditable={false}>
      <div className="flex items-center justify-between gap-2 border-b border-border px-2 py-1">
        <span className={label}>{name}</span>
        <button type="button" className={removeBtn} onClick={onRemove} aria-label={`Remove this ${name.toLowerCase()}`}>
          ✕
        </button>
      </div>
      {/* A block with nothing to set has no body — "Pages in this section" is
          the whole of what there is to know about it. */}
      {children !== undefined && <div className="p-2">{children}</div>}
    </NodeViewWrapper>
  );
}

// ── Picture ─────────────────────────────────────────────────────────────────

/**
 * 🛑 THE DESCRIPTION BELONGS TO THE IMAGE, NOT TO THE PAGE.
 *
 * The node writes `alt=""` unless somebody deliberately typed a different one
 * here, and `withImageAlts` fills the blank from the image record when the page
 * is served. That is what stops re-using a picture from shipping it
 * undescribed, and it means correcting a description once corrects every page
 * that shows it. The box below shows the record's description as its
 * placeholder, so overriding is a choice rather than an accident.
 */
function ImageView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const { files, uploadImage } = useContext(PageMediaContext);
  const attrs = node.attrs as { imageId: string; alt: string; caption: string };
  // One library, filtered: the picker offers pictures, not the policies.
  const images = files.filter((f) => isPictureType(f.contentType));
  const chosen = images.find((i) => i.id === attrs.imageId);

  return (
    <NodeChrome name="Picture" onRemove={deleteNode}>
      <div className="flex flex-col gap-3">
        <MediaPicker
          kind="image"
          // The Files manager's own square, beside every row: a picture is
          // chosen by looking at it, not by reading its dimensions.
          items={images.map((i) => ({
            id: i.id,
            label: i.title,
            sub: `${i.filename} · ${i.width}×${i.height} · ${fileSize(i.sizeBytes)}`,
            thumb: <FileThumb url={i.url} alt={i.alt} kind="image" size="row" />,
          }))}
          selectedId={attrs.imageId}
          accept={IMAGE_ACCEPT}
          limitText={IMAGE_LIMIT_TEXT}
          preview={
            chosen ? (
              <img src={chosen.url} alt={attrs.alt || chosen.alt || ""} className="h-24 w-32 shrink-0 bg-accent object-contain" />
            ) : (
              <div className="flex h-24 w-32 shrink-0 items-center justify-center bg-accent text-ui-xs text-foreground-subtle">No image</div>
            )
          }
          onPick={(id) => updateAttributes({ imageId: id })}
          onClear={() => updateAttributes({ imageId: "" })}
          onUpload={uploadImage}
        />
        {attrs.imageId && (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className={label}>Description (for screen readers)</span>
              <input
                className={input}
                value={attrs.alt}
                placeholder={chosen?.alt ?? ""}
                onChange={(e) => updateAttributes({ alt: e.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className={label}>Caption (shown under the image)</span>
              <input
                className={input}
                value={attrs.caption}
                onChange={(e) => updateAttributes({ caption: e.target.value })}
              />
            </label>
          </div>
        )}
      </div>
    </NodeChrome>
  );
}

/** The uuid in `/api/website/image/<id>`, or null for any other picture. */
const imageIdFrom = (src: string | null): string | null => /\/api\/website\/image\/([0-9a-fA-F-]{36})$/.exec(src ?? "")?.[1] ?? null;

export const PageImage = Node.create({
  name: "pageImage",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ imageId: { default: "" }, alt: { default: "" }, caption: { default: "" } }),
  parseHTML: () => [
    {
      tag: "figure",
      getAttrs: (el) => {
        // A <figure> that is not one of ours — pasted from a news site, say —
        // is REFUSED, and ProseMirror then parses its children instead. Claiming
        // it would turn a remote image into a broken one on a live page.
        const img = (el as HTMLElement).querySelector("img");
        const imageId = imageIdFrom(img?.getAttribute("src") ?? null);
        if (!imageId) return false;
        return { imageId, alt: img?.getAttribute("alt") ?? "", caption: (el as HTMLElement).querySelector("figcaption")?.textContent ?? "" };
      },
    },
  ],
  renderHTML: ({ node }) => {
    const attrs = node.attrs as { imageId: string; alt: string; caption: string };
    const img = ["img", { src: imageSrc(attrs.imageId), alt: attrs.alt }];
    return attrs.caption ? ["figure", {}, img, ["figcaption", {}, attrs.caption]] : ["figure", {}, img];
  },
  addNodeView: () => ReactNodeViewRenderer(ImageView),
});

// ── Callout ─────────────────────────────────────────────────────────────────

/**
 * An aside — the site's existing treatment, lifted from /about/history rather
 * than invented, so there is one aside style and not two that nearly match.
 *
 * Its contents are ORDINARY EDITABLE PROSE, so what you see in the editor is
 * what the page shows. The frame is only there to say what it is and to give a
 * way of removing it: a callout you cannot delete is a callout for ever.
 */
function CalloutView({ deleteNode }: NodeViewProps) {
  return (
    // No NodeChrome frame: `.prose-page aside[data-callout]` gives this element
    // the SAME treatment the public page does, so what is on screen is what
    // gets published. Only the header rides on top.
    <NodeViewWrapper as="aside" data-callout="">
      <div className="mb-1 flex items-center justify-between gap-2" contentEditable={false}>
        <span className={label}>Callout</span>
        <button type="button" className={removeBtn} onClick={deleteNode} aria-label="Remove this callout">
          ✕
        </button>
      </div>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}

export const PageCallout = Node.create({
  name: "pageCallout",
  group: "block",
  // PARAGRAPHS ONLY. A callout is a short note beside the argument, not a
  // container — and a schema that accepts any block accepts a picture, a
  // documents list and a heading, so "insert a picture" with the caret in a
  // callout puts the picture INSIDE it. Nobody means that.
  content: "paragraph+",
  defining: true,
  parseHTML: () => [{ tag: "aside[data-callout]" }],
  renderHTML: () => ["aside", { "data-callout": "" }, 0],
  addNodeView: () => ReactNodeViewRenderer(CalloutView),
});

// ── Documents list ──────────────────────────────────────────────────────────

/**
 * A whole FOLDER of files, listed and kept listed. The node view names the
 * folder AND lists what is in it right now, because the point is that the
 * contents are NOT here: they come from the Files library, and adding a
 * policy there changes this page without anybody editing it.
 *
 * 🛑 The stored value is the folder's UUID, never its name. A folder is a row
 * the office renames, and a page that stored "Policies" would empty itself the
 * moment somebody tidied the Files screen.
 */
function DocumentsView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const { files, folders } = useContext(PageMediaContext);
  const folderId = node.attrs.folderId as string;
  const chosen = folders.find((f) => f.id === folderId);
  // The folder AND everything inside it — what the published page lists, so the
  // preview must not promise less.
  const subtree = chosen ? folderSubtreeIds(folders, chosen.id) : null;
  const listed = files.filter((f) => f.folderId && subtree?.has(f.folderId) && !isPictureType(f.contentType));

  return (
    <NodeChrome name="Document list" onRemove={deleteNode}>
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <span className={label}>Which folder</span>
          {/* The same picker as the Files screen: type to find a folder by any
              part of its path. A flat dropdown stops working the day the tree
              is three levels deep. */}
          <TypeAhead
            key={folderId}
            items={folderPickerItems(folders)}
            onPick={(it) => updateAttributes({ folderId: it.id })}
            onClear={() => updateAttributes({ folderId: "" })}
            initialValue={chosen ? folderPathById(folders, chosen.id) : ""}
            placeholder="Choose a folder…"
            ariaLabel="Which folder"
            inputClassName={`w-56 ${control}`}
            minChars={1}
            suggestOnEmpty={8}
          />
        </div>
        {/* What the page will show, from the library, today. Not editable here
            on purpose — the library is where a file is named and filed. */}
        {!chosen ? null : listed.length === 0 ? (
          <span className="text-ui-xs text-foreground-subtle">Nothing in that folder yet.</span>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {listed.map((d) => (
              <li key={d.id} className="text-ui-xs text-foreground-subtle">
                {d.year ? `${d.year} ` : ""}
                {d.title}
              </li>
            ))}
          </ul>
        )}
      </div>
    </NodeChrome>
  );
}

export const DocumentsListNode = Node.create({
  name: "documentsList",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ folderId: { default: "" } }),
  parseHTML: () => [
    {
      tag: 'div[data-block="documents"]',
      getAttrs: (el) => {
        // A uuid or nothing. REFUSING anything else (a category name, say) is
        // right: the same rule `splitPageBody` applies on the way out, so the
        // page is visibly wrong in both places rather than quietly listing the
        // wrong folder in one of them.
        const value = (el as HTMLElement).getAttribute(DOCUMENTS_KEY);
        return isUuid(value) ? { folderId: value } : false;
      },
    },
  ],
  renderHTML: ({ node }) => ["div", { "data-block": "documents", [DOCUMENTS_KEY]: node.attrs.folderId as string }],
  addNodeView: () => ReactNodeViewRenderer(DocumentsView),
});

// ── Form embed ──────────────────────────────────────────────────────────────

const isEmbed = (v: string | null): v is EmbedKind => !!v && (EMBED_KINDS as readonly string[]).includes(v);

function EmbedView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const embed = node.attrs.embed as EmbedKind;
  return (
    // Named as what it IS: the choice is made in the insert menu (see
    // INSERT_GROUPS), so by the time this renders it is a mailing list signup,
    // not a category. The picker stays for changing one's mind.
    <NodeChrome name={EMBED_LABELS[embed] ?? "Form or list"} onRemove={deleteNode}>
      <label className="flex flex-col gap-1">
        <span className={label}>Change to</span>
        <select
          className={`w-72 ${control}`}
          value={embed}
          onChange={(e) => updateAttributes({ embed: e.target.value })}
        >
          {EMBED_GROUPS.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.kinds.map((k) => (
                <option key={k} value={k}>
                  {EMBED_LABELS[k]}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
    </NodeChrome>
  );
}

export const FormEmbedNode = Node.create({
  name: "formEmbed",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ embed: { default: "donate-general" as EmbedKind } }),
  parseHTML: () => [
    {
      tag: 'div[data-block="embed"]',
      getAttrs: (el) => {
        const value = (el as HTMLElement).getAttribute("data-embed");
        return isEmbed(value) ? { embed: value } : false;
      },
    },
  ],
  renderHTML: ({ node }) => ["div", { "data-block": "embed", "data-embed": node.attrs.embed as string }],
  addNodeView: () => ReactNodeViewRenderer(EmbedView),
});

// ── Button ──────────────────────────────────────────────────────────────────

/**
 * A CALL TO ACTION: words, somewhere to go, and which of the two it is.
 *
 * 🛑 THE STYLE IS A MEANING, NOT A LOOK. "Main action" and "Secondary" is the
 * whole choice — no colour, no size, no fill. A styled node would re-create
 * the block model; instead the office chooses what the button IS FOR while `.btn`
 * keeps deciding what it looks like. See BUTTON_VARIANTS in lib/site-blocks.ts.
 *
 * The address is stored the same two ways a prose link is: a page ID for
 * somewhere on this site, so the button follows its target when the page moves,
 * or a plain address for anywhere else.
 */
function ButtonView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const { pages } = useContext(PageMediaContext);
  const attrs = node.attrs as { label: string; href: string; pageId: string | null; variant: ButtonVariant };
  /**
   * The page this button points at — found BY ID where there is one and BY
   * ADDRESS where there is not.
   *
   * 🛑 BOTH HALVES, the same test the toolbar's internal-link picker uses. A
   * DEVELOPER page (/membership, /join) has no record and so no id: matching on
   * the id alone would leave the picker looking empty on every reload while the
   * button points perfectly well at /membership.
   */
  const target = pages.find((p) => (attrs.pageId ? p.pageId === attrs.pageId : !!attrs.href && `/${p.slug}` === attrs.href));
  // Only asked when no page has been chosen. A page IS an address, so offering
  // both at once is offering the same setting twice.
  const external = !target;

  return (
    <NodeChrome name="Button" onRemove={deleteNode}>
      <div className="flex flex-col gap-3">
        <div className="grid gap-2 sm:grid-cols-[2fr_1fr]">
          <label className="flex flex-col gap-1">
            <span className={label}>Words on the button</span>
            <input className={input} value={attrs.label} placeholder="Give to the Society" onChange={(e) => updateAttributes({ label: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={label}>Style</span>
            <select className={input} value={attrs.variant} onChange={(e) => updateAttributes({ variant: e.target.value })}>
              {BUTTON_VARIANTS.map((v) => (
                <option key={v} value={v}>
                  {BUTTON_VARIANT_LABELS[v]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-col gap-1">
          <span className={label}>Goes to a page on this site</span>
          {/* The same picker as the toolbar's Internal link, over the same list:
              a button and a link cannot offer two different sites. */}
          <TypeAhead
            key={attrs.pageId ?? attrs.href ?? "none"}
            items={pages.map((p) => ({ id: p.id, label: p.heading, sub: `/${p.slug}` }))}
            onPick={(it) => {
              const page = pages.find((p) => p.id === it.id);
              if (!page) return;
              // Both, exactly as `linkToPage` writes a prose link: the href is
              // correct wherever the HTML is read, and the id is what makes it
              // follow the page. A developer page has no id and keeps only the
              // address.
              updateAttributes({ pageId: page.pageId ?? null, href: `/${page.slug}` });
            }}
            onClear={() => updateAttributes({ pageId: null, href: "" })}
            initialValue={target ? target.heading : ""}
            placeholder="Search pages…"
            ariaLabel="Which page the button goes to"
            inputClassName={input}
            minChars={1}
            suggestOnEmpty={8}
          />
        </div>
        {external && (
          <label className="flex flex-col gap-1">
            <span className={label}>Or an address elsewhere</span>
            <input className={input} value={attrs.href} placeholder="https://…" onChange={(e) => updateAttributes({ href: e.target.value })} />
            {/* The renderer drops a button whose address it cannot trust, so an
                unusable one has to be visible HERE — a control that silently
                disappears on publish is the failure this codebase keeps
                finding. Shown only once something has been typed. */}
            {attrs.href.trim() !== "" && !isSafeLinkUrl(attrs.href.trim()) && (
              <span className="text-ui-xs text-bad">Start with https://, mailto: or / for a page on this site.</span>
            )}
          </label>
        )}
      </div>
    </NodeChrome>
  );
}

const variantOf = (v: string | null): ButtonVariant => (BUTTON_VARIANTS as readonly string[]).includes(v ?? "") ? (v as ButtonVariant) : "primary";

export const PageButtonNode = Node.create({
  name: "pageButton",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ label: { default: "" }, href: { default: "" }, pageId: { default: null }, variant: { default: "primary" as ButtonVariant } }),
  parseHTML: () => [
    {
      tag: 'div[data-block="button"]',
      getAttrs: (el) => {
        const e = el as HTMLElement;
        const pageId = e.getAttribute("data-page-id");
        return {
          label: e.getAttribute("data-label") ?? "",
          href: e.getAttribute("data-href") ?? "",
          pageId: isUuid(pageId) ? pageId : null,
          variant: variantOf(e.getAttribute("data-variant")),
        };
      },
    },
  ],
  // 🛑 `data-page-id` IS OMITTED WHEN THERE ISN'T ONE, rather than written as an
  // empty string. `renderHTML` is what the save stores, so an attribute that
  // appears with a blank value for every external button would be a difference
  // between what was parsed and what is written — and the round-trip test in
  // tests/unit/page-node-roundtrip.test.ts exists because that difference
  // rewrites the Society's pages a little more every time one is opened.
  renderHTML: ({ node }) => {
    const attrs = node.attrs as { label: string; href: string; pageId: string | null; variant: ButtonVariant };
    return [
      "div",
      {
        "data-block": "button",
        "data-label": attrs.label,
        "data-href": attrs.href,
        ...(attrs.pageId ? { "data-page-id": attrs.pageId } : {}),
        "data-variant": attrs.variant,
      },
    ];
  },
  addNodeView: () => ReactNodeViewRenderer(ButtonView),
});

// ── Send us a message ───────────────────────────────────────────────────────

/**
 * A contact form on any page, addressed to one of the Society's mailboxes.
 *
 * 🛑 THE ADDRESS IS NEVER IN THE PAGE. The block stores a KEY — "membership" —
 * and the server looks the mailbox up when it relays the message, so nothing a
 * visitor's browser receives contains an organisation address to harvest. That is also
 * why the choice is a fixed list rather than a box to type an address into:
 * a typed address would be both public and un-auditable.
 *
 * It posts to the SAME relay as /contact, with the same honeypot, the same
 * per-IP limit and the same log. A second contact pathway would mean a second
 * set of spam defences, and the second one is always the weaker.
 */
function ContactFormView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const recipient = node.attrs.recipient as RecipientKey;
  return (
    <NodeChrome name="Send us a message" onRemove={deleteNode}>
      <label className="flex flex-col gap-1">
        <span className={label}>Who it goes to</span>
        <select className={`w-72 ${control}`} value={recipient} onChange={(e) => updateAttributes({ recipient: e.target.value })}>
          {CONTACT_RECIPIENTS.map((r) => (
            <option key={r.key} value={r.key}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
    </NodeChrome>
  );
}

export const ContactFormNode = Node.create({
  name: "contactForm",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ recipient: { default: "office" as RecipientKey } }),
  parseHTML: () => [
    {
      tag: 'div[data-block="contact"]',
      getAttrs: (el) => {
        const value = (el as HTMLElement).getAttribute("data-recipient");
        // Refused rather than defaulted, matching what `splitPageBody` does on
        // the way out: a form that quietly writes to a different mailbox from
        // the one the page names is worse than a form that is visibly missing.
        return isRecipientKey(value) ? { recipient: value } : false;
      },
    },
  ],
  renderHTML: ({ node }) => ["div", { "data-block": "contact", "data-recipient": node.attrs.recipient as string }],
  addNodeView: () => ReactNodeViewRenderer(ContactFormView),
});

// ── Events, as cards ────────────────────────────────────────────────────────

/**
 * The next few events as a row of cards, with their promotional pictures.
 *
 * The "next few events" embed is a vertical list of titles and dates — right
 * in the middle of a page of prose, wrong when the events ARE the point of the
 * page. These are the cards for that page.
 *
 * 🛑 HOW MANY IS THE ONLY SETTING, and a category filter is deliberately absent
 * rather than forgotten. Categories are rows the office renames in Settings; a
 * filter stored by slug empties the block silently the day one is renamed (the
 * reason the documents list stores a folder's id), and storing the id instead
 * would need the events section's own read permission, which a
 * `website_editor` does not have. Neither cost is worth a filter nobody has
 * asked for yet.
 */
function EventsTeaserView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const count = node.attrs.count as number;
  return (
    <NodeChrome name="Events, as cards" onRemove={deleteNode}>
      <label className="flex flex-col gap-1">
        <span className={label}>How many</span>
        <select
          className={`w-24 ${control}`}
          value={count}
          onChange={(e) => updateAttributes({ count: Number(e.target.value) })}
        >
          {Array.from({ length: TEASER_MAX - TEASER_MIN + 1 }, (_, i) => TEASER_MIN + i).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
    </NodeChrome>
  );
}

/** A stored count, clamped. Duplicating `teaserCount` here would be two rules;
 *  this parses and the lib clamps, so the editor and the renderer agree. */
const parsedCount = (raw: string | null): number => {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return TEASER_DEFAULT;
  return Math.min(TEASER_MAX, Math.max(TEASER_MIN, n));
};

export const EventsTeaserNode = Node.create({
  name: "eventsTeaser",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes: () => ({ count: { default: TEASER_DEFAULT } }),
  parseHTML: () => [
    {
      tag: 'div[data-block="events"]',
      getAttrs: (el) => ({ count: parsedCount((el as HTMLElement).getAttribute("data-count")) }),
    },
  ],
  renderHTML: ({ node }) => ["div", { "data-block": "events", "data-count": String(node.attrs.count as number) }],
  addNodeView: () => ReactNodeViewRenderer(EventsTeaserView),
});

// ── Pages in this section ───────────────────────────────────────────────────

/**
 * The pages under this one, read out of the navigation tree when the page is
 * served.
 *
 * 🛑 IT HAS NO SETTINGS, AND THAT IS THE FEATURE. Anything this block could be
 * configured with would be a second copy of the navigation, drifting from the
 * rail beside it (docs/site-navigation.md, decision 9). The page it is on is
 * the question; the tree is the answer, and the way to change what it lists
 * is to change the navigation.
 *
 * 🛑 SO THE FRAME IS ITS NAME AND NOTHING ELSE. There is no control here, so
 * there is nothing for a sentence to explain — and a caption under an empty box
 * saying what the box does is the helper copy docs/copy-style.md makes a hard
 * rule against. A preview of the real pages would need the tree inside the
 * editor bundle, which cannot reach a service (src/admin/CLAUDE.md), and would
 * go stale against a page published in the next tab.
 */
function SectionPagesView({ deleteNode }: NodeViewProps) {
  return <NodeChrome name="Pages in this section" onRemove={deleteNode} />;
}

export const SectionPagesNode = Node.create({
  name: "sectionPages",
  group: "block",
  atom: true,
  draggable: true,
  parseHTML: () => [{ tag: 'div[data-block="section-pages"]' }],
  renderHTML: () => ["div", { "data-block": "section-pages" }],
  addNodeView: () => ReactNodeViewRenderer(SectionPagesView),
});

// ── Question and answer ─────────────────────────────────────────────────────

/**
 * ONE question that opens to reveal its answer. Several in a row are an FAQ.
 *
 * 🛑 `<details>`/`<summary>` AND NO JAVASCRIPT. The browser already does this:
 * keyboard operable, announced as a disclosure, and open-able with scripting
 * off. A scripted accordion on this site would need an inline handler, and
 * those are dead under the production build's CSP (docs/conventions.md) —
 * which dev hides, so it would ship broken.
 *
 * It is one question per block rather than a container of them, because a
 * container is a thing to get in and out of: the office reorders questions by
 * dragging one, and deletes one by removing one. The CSS joins consecutive
 * questions into a single list, so an FAQ is what several of these look like.
 *
 * The ANSWER is ordinary editable prose — what you see in the editor is what
 * the page shows. Only the question rides in the frame, because a `<summary>`
 * is a label rather than a paragraph.
 */
function FaqView({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const question = node.attrs.question as string;
  return (
    // `open` on the wrapper and NOT in renderHTML: the answer has to be visible
    // to be typed into, and the stored page starts closed.
    <NodeViewWrapper as="details" data-faq="" open>
      {/* `data-faq-edit` turns the +/− marker off: in the editor the answer is
          always visible so the reader can type into it, and a minus that opens
          nothing is a control that lies. */}
      <summary data-faq-edit="" className="flex items-center justify-between gap-2" contentEditable={false}>
        <input
          className={`${input} font-sans`}
          value={question}
          placeholder="What does membership cost?"
          aria-label="The question"
          onChange={(e) => updateAttributes({ question: e.target.value })}
          // A <summary> toggles its details on click, which would close the
          // block the moment somebody clicked into the question box.
          onClick={(e) => e.preventDefault()}
        />
        <button type="button" className={removeBtn} onClick={deleteNode} aria-label="Remove this question">
          ✕
        </button>
      </summary>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}

export const PageFaqNode = Node.create({
  name: "pageFaq",
  group: "block",
  // PARAGRAPHS ONLY, the same rule the callout follows: an answer is a short
  // note, and a schema that accepts any block accepts a picture and a documents
  // list, so "insert a picture" with the caret in an answer buries the picture
  // inside a collapsed question.
  content: "paragraph+",
  defining: true,
  draggable: true,
  addAttributes: () => ({ question: { default: "" } }),
  parseHTML: () => [
    {
      tag: "details[data-faq]",
      // The answer is the <div>; the <summary> is the question and must not be
      // parsed as content, or it would become a paragraph inside the answer AND
      // stay in the attribute — the same words twice, every save.
      contentElement: "div",
      getAttrs: (el) => ({ question: (el as HTMLElement).querySelector("summary")?.textContent ?? "" }),
    },
  ],
  renderHTML: ({ node }) => ["details", { "data-faq": "" }, ["summary", {}, node.attrs.question as string], ["div", {}, 0]],
  addNodeView: () => ReactNodeViewRenderer(FaqView),
});

// ── Live number ─────────────────────────────────────────────────────────────

const isFigure = (v: string | null): v is FigureKind => !!v && (FIGURE_KINDS as readonly string[]).includes(v);

/**
 * A number counted when the page is served, sitting inside a sentence.
 *
 * INSERTED, NEVER TYPED. That is the whole reason it is a node: a token somebody
 * types into prose can be misspelled, and a misspelled one is an invisible gap
 * mid-sentence on a live page. The chip IS the chooser, so there is no separate
 * control to find and the keyboard reaches it as an ordinary select.
 */
function FigureView({ node, updateAttributes }: NodeViewProps) {
  const kind = node.attrs.kind as FigureKind;
  return (
    <NodeViewWrapper as="span" className="inline-flex align-baseline">
      <select
        className="rounded border border-[var(--border-control)] bg-accent px-1 py-0 font-sans text-ui-xs text-foreground"
        value={kind}
        aria-label="Which live number"
        onChange={(e) => updateAttributes({ kind: e.target.value })}
      >
        {FIGURE_KINDS.map((k) => (
          <option key={k} value={k}>
            {FIGURE_LABELS[k]}
          </option>
        ))}
      </select>
    </NodeViewWrapper>
  );
}

export const LiveFigureNode = Node.create({
  name: "liveFigure",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ kind: { default: "listedTherapists" as FigureKind } }),
  parseHTML: () => [
    {
      tag: "span[data-figure]",
      getAttrs: (el) => {
        const value = (el as HTMLElement).getAttribute("data-figure");
        return isFigure(value) ? { kind: value } : false;
      },
    },
  ],
  renderHTML: ({ node }) => ["span", { "data-figure": node.attrs.kind as string }],
  addNodeView: () => ReactNodeViewRenderer(FigureView),
});

// ── How deep a list may go ──────────────────────────────────────────────────

/**
 * TWO LEVELS OF LIST, AND NO MORE.
 *
 * A paste from Word can bring four levels, and `.prose-page` styles two:
 * anything deeper renders at browser defaults, so a paste could produce a page
 * that looks nothing like the site. The cap is not a technical limit — it is
 * the design's, and two levels is as deep as anything the Society publishes
 * goes.
 *
 * A third level is FLATTENED INTO THE SECOND rather than dropped: the words are
 * the office's and losing them silently would be far worse than losing an indent.
 * Both routes in are covered — Tab (which `listKeymap` binds to sink an item)
 * and paste.
 */
export const MAX_LIST_DEPTH = 2;

const LIST_TYPES = new Set(["bulletList", "orderedList"]);

/** How many lists the cursor is inside. */
function listDepthAt(state: EditorState): number {
  const { $from } = state.selection;
  let depth = 0;
  for (let d = $from.depth; d > 0; d--) {
    if (LIST_TYPES.has($from.node(d).type.name)) depth++;
  }
  return depth;
}

/** One list item, plus any items lifted out of a nest that was too deep. */
function clampListItem(item: PMNode, listDepth: number): PMNode[] {
  const kept: PMNode[] = [];
  const lifted: PMNode[] = [];
  item.content.forEach((child) => {
    if (LIST_TYPES.has(child.type.name) && listDepth >= MAX_LIST_DEPTH) {
      child.content.forEach((sub) => lifted.push(...clampListItem(sub, listDepth)));
    } else {
      kept.push(...clampNode(child, listDepth));
    }
  });
  return [item.copy(Fragment.fromArray(kept)), ...lifted];
}

function clampNode(node: PMNode, depth: number): PMNode[] {
  if (!node.isBlock || node.isAtom) return [node];
  if (!LIST_TYPES.has(node.type.name)) return [node.copy(clampFragment(node.content, depth))];
  const listDepth = depth + 1;
  const items: PMNode[] = [];
  node.content.forEach((item) => items.push(...clampListItem(item, listDepth)));
  return [node.copy(Fragment.fromArray(items))];
}

function clampFragment(fragment: Fragment, depth: number): Fragment {
  const out: PMNode[] = [];
  fragment.forEach((node) => out.push(...clampNode(node, depth)));
  return Fragment.fromArray(out);
}

/** The cap, on a whole fragment: what a paste goes through, and what the test runs on real nodes. */
export const clampListDepth = (fragment: Fragment): Fragment => clampFragment(fragment, 0);

export const ListDepthCap = Extension.create({
  name: "listDepthCap",
  // Above the list keymap, so Tab is refused before it can sink an item.
  priority: 1000,
  addKeyboardShortcuts() {
    return { Tab: () => listDepthAt(this.editor.state) >= MAX_LIST_DEPTH };
  },
  addProseMirrorPlugins: () => [
    new Plugin({
      key: new PluginKey("listDepthCap"),
      props: {
        transformPasted: (slice) => new Slice(clampListDepth(slice.content), slice.openStart, slice.openEnd),
      },
    }),
  ],
});
