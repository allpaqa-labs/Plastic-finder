// Modal dialog container and command autocomplete popup styled after OpenCode CLI
// (packages/tui/src/ui/dialog.tsx, dialog-select.tsx, component/prompt/autocomplete.tsx).
import { flat, type Look, pad, sliceWidth, spread, width, windowStart, wrap } from "./screen.ts";

export type DialogSize = "medium" | "large" | "xlarge";

/** Horizontal inset constant matching OpenCode dialog.tsx. */
export const DIALOG_INSET = 3;

export interface DialogSelectOption {
  id: string;
  category?: string | undefined;
  title: string;
  description?: string | undefined;
  descriptionTone?: "dim" | "warn" | undefined;
  badge?: string | undefined;
  badgeTone?: "accent" | "warn" | "dim" | undefined;
  /** OpenCode DialogSelectChoice: renders ‹ value › (cycle) or `value ↵` (drill-in) when selected. */
  choice?: { value: string; open?: boolean | undefined; tone?: "accent" | "warn" | "dim" | undefined } | undefined;
}

/** Modal bounding box and clickable row coordinates in screen space. */
export interface DialogBox {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Screen coordinates of the top-right "esc" close label. */
  closeRow: number;
  closeCol: number;
  /** Mapping from screen row index to option id. */
  hits: Array<{ row: number; id: string }>;
}

export interface DialogResult {
  lines: string[];
  cursor?: [number, number] | undefined;
  box: DialogBox;
}

/** Clamped dialog width matching OpenCode dialogWidth(size) with maxWidth(screenW - 2). */
export function dialogWidth(screenW: number, size: DialogSize = "medium"): number {
  const base = size === "xlarge" ? 116 : size === "large" ? 88 : 60;
  return Math.max(20, Math.min(base, screenW - 2));
}

/** Inner content width inside the modal (excluding left/right DIALOG_INSET). */
export const dialogInnerWidth = (screenW: number, size: DialogSize = "medium") =>
  Math.max(16, dialogWidth(screenW, size) - DIALOG_INSET * 2);

/** Maximum number of body lines available inside the modal. */
export const dialogBodyRoom = (screenH: number, hasFooter = true) =>
  Math.max(3, screenH - 2 - (hasFooter ? 5 : 3));

/**
 * Formats an option value like OpenCode DialogSelectChoice.
 * Active rows show `‹ value ›` (toggle/cycle) or `  value ↵` (opens sub-dialog);
 * inactive rows pad both sides with 2 spaces to keep column width identical.
 */
export function dialogSelectChoice(value: string, active: boolean, open = false): string {
  if (!active) return `  ${value}  `;
  return open ? `  ${value} ↵` : `‹ ${value} ›`;
}

/** Builds an OpenCode-style selectable option list, degrading spacing before falling back to windowed scroll. */
export function renderDialogSelect(
  look: Look,
  options: readonly DialogSelectOption[],
  selected: number,
  w: number,
  room: number,
  footerNotes: readonly string[] = [],
): { lines: string[]; hits: Array<{ offset: number; id: string }> } {
  const { chosen, dim, accent, warn } = look;
  const tone = (kind: "accent" | "warn" | "dim" | undefined) => (kind === "accent" ? accent : kind === "warn" ? warn : dim);

  const build = (showAllNotes: boolean, gap: string[]) => {
    const lines: string[] = [];
    const hits: Array<{ offset: number; id: string }> = [];
    let prevCategory: string | undefined;

    options.forEach((opt, i) => {
      if (opt.category && opt.category !== prevCategory) {
        if (lines.length) lines.push(...gap);
        lines.push(`  ${look.color ? chosen(opt.category) : `[${opt.category}]`}`);
        prevCategory = opt.category;
      }
      const isSelected = i === selected;
      let trailing = "";
      if (opt.choice) {
        const text = dialogSelectChoice(opt.choice.value, isSelected, opt.choice.open);
        trailing = isSelected ? text : tone(opt.choice.tone)(text);
      } else if (opt.badge) {
        trailing = tone(opt.badgeTone)(opt.badge);
      }
      const rowText = trailing ? spread(flat(opt.title), trailing, Math.max(10, w - 4)) : flat(opt.title);
      hits.push({ offset: lines.length, id: opt.id });
      lines.push(look.row(rowText, isSelected, w));

      if (opt.description && (showAllNotes || isSelected)) {
        const descColor = opt.descriptionTone === "warn" ? warn : dim;
        for (const l of wrap(flat(opt.description), Math.max(10, w - 4))) {
          lines.push(`  ${descColor(l)}`);
        }
      }
    });

    if (footerNotes.length) {
      if (lines.length) lines.push(...gap);
      for (const note of footerNotes) {
        for (const l of wrap(flat(note), Math.max(10, w - 4))) {
          lines.push(`  ${dim(l)}`);
        }
      }
    }
    return { lines, hits };
  };

  const full = build(true, [""]);
  if (full.lines.length <= room) return full;
  const compact = build(false, [""]);
  if (compact.lines.length <= room) return compact;
  const tight = build(false, []);
  if (tight.lines.length <= room) return tight;

  const activeOffset = tight.hits[selected]?.offset ?? 0;
  const start = windowStart(activeOffset, tight.lines.length, room);
  const lines = tight.lines.slice(start, start + room);
  const hits = tight.hits
    .filter((h) => h.offset >= start && h.offset < start + room)
    .map((h) => ({ offset: h.offset - start, id: h.id }));
  return { lines, hits };
}

/**
 * Renders an OpenCode-style modal container over a dimmed background (or box borders under NO_COLOR).
 * - Top position: floor(height / 4), automatically shifted up if the modal would overflow.
 * - Horizontal padding: DIALOG_INSET (3 columns).
 * - Header: bold title on the left, "esc" hint on the right.
 */
export function renderDialog(
  look: Look,
  opts: {
    title: string;
    body: readonly string[];
    hits?: ReadonlyArray<{ offset: number; id: string }> | undefined;
    footer?: string | undefined;
    cursor?: [number, number] | undefined;
    w: number;
    h: number;
    size?: DialogSize | undefined;
    background?: readonly string[] | undefined;
  },
): DialogResult {
  const { title, body, hits = [], footer = "", cursor, w, h, size = "medium", background } = opts;
  const modalW = dialogWidth(w, size);
  const inset = DIALOG_INSET;
  const inner = modalW - inset * 2;
  const hasFooter = footer.length > 0;
  const maxBody = dialogBodyRoom(h, hasFooter);
  const visibleBody = body.slice(0, maxBody);

  const header = spread(look.strong(flat(title)), look.dim("esc"), inner);
  const fullContent: string[] = [header, "", ...visibleBody, ...(hasFooter ? ["", footer] : [])];
  const tight = fullContent.length + 2 > h;
  const content: string[] = tight ? [header, ...visibleBody, ...(hasFooter ? [footer] : [])] : fullContent;
  const modalH = content.length + (tight ? 0 : 2);

  const left = Math.max(0, Math.floor((w - modalW) / 2));
  const baseTop = Math.floor(h / 4);
  const top = Math.max(0, Math.min(baseTop, h - modalH));

  const padL = " ".repeat(inset);
  const padR = " ".repeat(inset);
  const borderPadL = " ".repeat(inset - 1);
  const borderPadR = " ".repeat(inset - 1);

  const modalLines: string[] = look.color
    ? [
        ...(tight ? [] : [look.surface("", modalW)]),
        ...content.map((l) => look.surface(`${padL}${pad(l, inner)}${padR}`, modalW)),
        ...(tight ? [] : [look.surface("", modalW)]),
      ]
    : [
        ...(tight ? [] : [`┌${"─".repeat(modalW - 2)}┐`]),
        ...content.map((l) => `│${borderPadL}${pad(l, inner)}${borderPadR}│`),
        ...(tight ? [] : [`└${"─".repeat(modalW - 2)}┘`]),
      ];

  const lines = Array.from({ length: h }, (_, row) => {
    const bg = background?.[row] ?? "";
    const inModal = row >= top && row < top + modalH;
    if (!inModal) return background ? look.scrim(pad(sliceWidth(bg, 0, w), w)) : "";
    const leftBg = left > 0 ? (background ? look.scrim(sliceWidth(bg, 0, left)) : " ".repeat(left)) : "";
    const rightStart = left + modalW;
    const rightW = Math.max(0, w - rightStart);
    const rightBg = rightW > 0 ? (background ? look.scrim(sliceWidth(bg, rightStart, w)) : " ".repeat(rightW)) : "";
    return `${leftBg}${modalLines[row - top]!}${rightBg}`;
  });

  const headerRow = top + (tight ? 0 : 1);
  const bodyTop = headerRow + (tight ? 1 : 2);
  const screenHits = hits
    .filter((hit) => hit.offset >= 0 && hit.offset < visibleBody.length)
    .map((hit) => ({ row: bodyTop + hit.offset, id: hit.id }));

  const screenCursor: [number, number] | undefined = cursor
    ? [Math.min(h - 1, bodyTop + cursor[0]), Math.min(w - 1, left + inset + cursor[1])]
    : undefined;

  const box: DialogBox = {
    left,
    top,
    width: modalW,
    height: modalH,
    closeRow: headerRow,
    closeCol: left + inset + Math.max(0, inner - width("esc")),
    hits: screenHits,
  };

  return { lines, cursor: screenCursor, box };
}

/** Screen bounding box and clickable row coordinates for the command popup. */
export interface MenuBox {
  left: number;
  top: number;
  width: number;
  height: number;
  hits: Array<{ row: number; command: string }>;
}

const MAX_MENU_VISIBLE = 12;

/**
 * Renders the command autocomplete popup matching OpenCode Autocomplete + AutocompleteRail.
 * - Anchored flush above the input field with a 1-column left rail (accent when selected, faint otherwise; ▌/│ under NO_COLOR).
 * - Rows sit on the panel surface (#1e1e20); the selected row is fully highlighted.
 */
export function renderCommandPopup(
  look: Look,
  items: ReadonlyArray<[string, string]>,
  selected: number,
  w: number,
  maxRows: number,
): { lines: string[]; hits: Array<{ offset: number; command: string }> } {
  if (!items.length || maxRows <= 0) return { lines: [], hits: [] };
  const visible = Math.min(items.length, MAX_MENU_VISIBLE, maxRows);
  if (visible <= 0) return { lines: [], hits: [] };

  const from = windowStart(selected, items.length, visible);
  const shown = items.slice(from, from + visible);
  const bodyW = Math.max(10, w - 1);
  const textRoom = Math.max(8, bodyW - 2);
  const hits: Array<{ offset: number; command: string }> = [];

  const rows = shown.map(([cmd, note], i) => {
    const isSelected = from + i === selected;
    const text = pad(`${pad(cmd, 12)}${look.dim(flat(note))}`, textRoom);
    hits.push({ offset: i, command: cmd });
    if (!look.color) {
      const rail = isSelected ? "▌" : "│";
      return `${rail} ${pad(`${pad(cmd, 12)}${flat(note)}`, textRoom)} `;
    }
    const rail = isSelected ? look.accent("┃") : look.faint("┃");
    if (isSelected) return `${rail}${look.row(text, true, bodyW)}`;
    return `${rail}${look.surface(` ${text} `, bodyW)}`;
  });

  return { lines: rows, hits };
}
