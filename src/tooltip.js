// One tooltip for the whole panel, shown for anything carrying `data-tip`.
//
// The browser's own `title` bubble takes over a second to appear, can't be
// reached from the keyboard, ignores the panel's theme, and runs every fact
// together on one line. A good half of what a meter knows is only in its
// tooltip, so it is worth one that is quick and can hold a short list.
//
// Lines are separated with a newline. The first is the heading.

const OPEN_AFTER = 380;
// Moving between neighbours reads as one hover, not a fresh one each time.
const STILL_WARM = 500;
const MARGIN = 8;
const GAP = 7;

export function installTooltips(host = document.body) {
  const box = document.createElement("div");
  box.className = "tip";
  box.setAttribute("role", "tooltip");
  box.id = "tip";
  host.append(box);

  let target = null;
  let timer = 0;
  let closedAt = 0;

  function open(el) {
    const text = el.dataset.tip;
    if (!text || !el.isConnected) return;
    target = el;
    box.replaceChildren(
      ...text.split("\n").map((line, i) => {
        const row = document.createElement("div");
        row.className = i ? "tip-line" : "tip-head";
        row.textContent = line;
        return row;
      })
    );
    place(el);
    box.classList.add("on");
    el.setAttribute("aria-describedby", "tip");
  }

  // Above the element, or below when there is no room, and never past the edge
  // of the window: the panel is its own window, so anything outside is cut off.
  function place(el) {
    const at = el.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = box;
    const x = Math.min(
      Math.max(at.left + at.width / 2 - w / 2, MARGIN),
      document.documentElement.clientWidth - w - MARGIN
    );
    const above = at.top - h - GAP;
    const below = above < MARGIN;
    box.style.transform = `translate(${Math.round(x)}px, ${Math.round(
      below ? at.bottom + GAP : above
    )}px)`;
  }

  function close() {
    clearTimeout(timer);
    timer = 0;
    if (!target) return;
    target.removeAttribute("aria-describedby");
    target = null;
    closedAt = Date.now();
    box.classList.remove("on");
  }

  function consider(el, delay) {
    if (el === target) return;
    close();
    if (!el) return;
    timer = setTimeout(() => open(el), Date.now() - closedAt < STILL_WARM ? 0 : delay);
  }

  host.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    consider(event.target.closest?.("[data-tip]"), OPEN_AFTER);
  });
  document.addEventListener("pointerleave", close);
  // Keyboard focus only: a click focuses too, and shouldn't pop a bubble over
  // the thing just clicked.
  host.addEventListener("focusin", (event) => {
    if (event.target.matches(":focus-visible"))
      consider(event.target.closest("[data-tip]"), OPEN_AFTER);
  });
  host.addEventListener("focusout", close);
  host.addEventListener("pointerdown", close);
  document.addEventListener("scroll", close, true);
  document.addEventListener("keydown", close);
  window.addEventListener("blur", close);

  return {
    close,
    // Called after a render: the figures behind an open tooltip may have moved
    // on, and what it was pointing at may be gone.
    refresh() {
      if (!target) return;
      if (!target.isConnected || !target.dataset.tip) close();
      else open(target);
    },
  };
}
