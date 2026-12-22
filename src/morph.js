// Brings what is on screen in line with freshly rendered markup, changing only
// what differs.
//
// Each screen is written as one HTML string, which keeps it easy to read. But
// assigning that string to innerHTML threw every element away and built new
// ones, on every render, several times per refresh. Nothing could move from its
// old value to its new one, because the old one was gone; hover states and
// tooltips blinked out mid-read; and focus had to be hunted down again after
// each refresh. Keeping the elements is what lets a meter slide to its new level.
//
// Two elements are taken to be the same thing when they share a tag, a key and
// a first class name. `data-key` marks the ones that must never be mistaken for
// a neighbour — a meter, an account row — so an account being hidden doesn't
// slide the next one's numbers into its bar.

export function morph(root, html) {
  const next = document.createElement("template");
  next.innerHTML = html;
  patchChildren(root, next.content);
}

const keyOf = (node) =>
  node.nodeType === 1 ? node.getAttribute("data-key") || node.id || "" : "";

const sameThing = (a, b) =>
  a.nodeType === b.nodeType &&
  a.nodeName === b.nodeName &&
  (a.nodeType !== 1 || (keyOf(a) === keyOf(b) && a.classList[0] === b.classList[0]));

// Indentation between tags is there for whoever reads the template. Dropped the
// way JSX drops it, so it can't shift which element lines up with which.
const isIndent = (node) =>
  node.nodeType === 3 && node.nodeValue.includes("\n") && !node.nodeValue.trim();

function patchChildren(from, to) {
  const wanted = [];
  const keys = new Set();
  for (const node of to.childNodes) {
    if (isIndent(node) || node.nodeType === 8) continue;
    wanted.push(node);
    const key = keyOf(node);
    if (key) keys.add(key);
  }

  let cursor = from.firstChild;
  for (const node of wanted) {
    const match = findMatch(cursor, node);
    if (!match) {
      from.insertBefore(node, cursor);
      continue;
    }
    // Whatever was passed over is gone from the new screen, unless its key says
    // it only moved: then the match comes up to meet it instead.
    while (cursor !== match && !keys.has(keyOf(cursor))) cursor = drop(from, cursor);
    if (cursor === match) cursor = match.nextSibling;
    else move(from, match, cursor);
    patch(match, node);
  }
  while (cursor) cursor = drop(from, cursor);
}

function findMatch(cursor, node) {
  // Text has no identity to look for further along; it is whatever sits here.
  if (node.nodeType !== 1) return cursor && sameThing(cursor, node) ? cursor : null;
  for (let at = cursor; at; at = at.nextSibling) if (sameThing(at, node)) return at;
  return null;
}

function drop(parent, node) {
  const after = node.nextSibling;
  parent.removeChild(node);
  return after;
}

// `moveBefore` keeps focus and running animations through the move, which
// re-inserting an element loses.
function move(parent, node, before) {
  if (parent.moveBefore) parent.moveBefore(node, before);
  else parent.insertBefore(node, before);
}

function patch(el, next) {
  if (el.nodeType !== 1) {
    if (el.nodeValue !== next.nodeValue) el.nodeValue = next.nodeValue;
    return;
  }
  // Something else is in charge of what's in here: the readout following the
  // pointer along a chart would otherwise blink out on every render.
  if (el.hasAttribute("data-keep") && next.hasAttribute("data-keep")) return;
  for (const { name, value } of [...next.attributes])
    if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  for (const { name } of [...el.attributes])
    if (!next.hasAttribute(name)) el.removeAttribute(name);

  if (el.nodeName === "INPUT") syncInput(el, next);
  patchChildren(el, next);
}

// The `checked` and `value` attributes are only an input's starting point; once
// it has been touched it stops following them. A switch the backend refused to
// flip has to go back, and a field being typed in has to be left alone.
function syncInput(el, next) {
  if (el.type === "checkbox") {
    const on = next.hasAttribute("checked");
    if (el.checked !== on) el.checked = on;
  } else if (el !== document.activeElement) {
    const value = next.getAttribute("value") ?? "";
    if (el.value !== value) el.value = value;
  }
}
