// Drawn rather than typed: glyphs such as ⟳, ✎ and ✕ come out at a different
// weight and baseline in every font, so they never line up with each other or
// with the labels beside them.
const icon =
  (body, stroke = 2) =>
  (size = 14) =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const refreshIcon = icon(`<path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10"/><path d="M23 4v6h-6"/>`, 1.9);

// A mirrored pair: arrows out to the corners, arrows back in from them.
export const expandIcon = icon(`<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>`, 1.9);
export const shrinkIcon = icon(`<path d="M20 10h-6V4M4 14h6v6M14 10l7-7M10 14l-7 7"/>`, 1.9);

export const nextIcon = icon(`<path d="M9.5 6l6 6-6 6"/>`, 2.2);
export const backIcon = icon(`<path d="M14.5 6l-6 6 6 6"/>`, 2.2);
export const openIcon = icon(`<path d="M6 9.5l6 6 6-6"/>`, 2.2);
export const checkIcon = icon(`<path d="M5 12.5l4.5 4.5L19 7.5"/>`, 2.4);
export const closeIcon = icon(`<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`, 2.2);
export const plusIcon = icon(`<path d="M12 5.5v13M5.5 12h13"/>`, 2.2);
export const minusIcon = icon(`<path d="M5.5 12h13"/>`, 2.2);
export const editIcon = icon(`<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/>`, 1.9);
export const alertIcon = icon(`<path d="M12 4L2.8 20h18.4zM12 10v4.2M12 17.2v.1"/>`, 2);
export const widgetIcon = icon(`<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 15h4M14 15h3"/>`, 2);
export const bellIcon = icon(`<path d="M6 10a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 15 6 10zM10 20a2.2 2.2 0 0 0 4 0"/>`, 2);
export const powerIcon = icon(`<path d="M12 3.5v8M6.6 7a8 8 0 1 0 10.8 0"/>`, 2);

// A clock wound back: a reset banked against a limit.
export const resetIcon = icon(`<path d="M3.6 13.6A8.5 8.5 0 1 0 5.4 6.4L3 8.8M3 3.8v5h5"/>`, 2.1);

const codexIcon = icon(`<circle cx="12" cy="12" r="8.5"/><path d="M8.5 10l2.5 2-2.5 2M13 14.5h3"/>`);
const claudeIcon = icon(`<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/>`);
export const providerIcon = (provider, size) =>
  provider === "claude" ? claudeIcon(size) : codexIcon(size);
