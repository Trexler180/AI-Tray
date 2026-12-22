// Every screen reaches the page through morph(), so a mistake in it is a mistake
// everywhere. What matters: the page always ends up exactly as the markup says,
// and whatever is still on screen is still the same element.

import { test } from "node:test";
import assert from "node:assert/strict";
import { document, markup, page } from "./dom.mjs";

globalThis.document = document;
const { morph } = await import("../src/morph.js");

const meter = (key, level, extra = "") =>
  `<div class="m ${extra}" data-key="${key}" style="--f:${level}%"><b>${level}%</b></div>`;

test("a new level lands in the element that was there", () => {
  const root = page(meter("a", 10));
  const [bar] = root.childNodes;
  const [number] = bar.childNodes;
  morph(root, meter("a", 20));
  assert.equal(root.childNodes[0], bar);
  assert.equal(bar.childNodes[0], number);
  assert.equal(markup(root), markup(page(meter("a", 20))));
});

test("losing one leaves its neighbours as they were", () => {
  const root = page(meter("a", 10) + meter("b", 20) + meter("c", 30));
  const [, b, c] = root.childNodes;
  morph(root, meter("b", 20) + meter("c", 35));
  assert.deepEqual(root.childNodes, [b, c]);
});

test("a new one goes in between without disturbing the rest", () => {
  const root = page(meter("a", 10) + meter("c", 30));
  const [a, c] = root.childNodes;
  morph(root, meter("a", 10) + meter("b", 20) + meter("c", 30));
  assert.equal(root.childNodes[0], a);
  assert.equal(root.childNodes[2], c);
});

test("changing places moves the elements themselves", () => {
  const root = page(meter("a", 10) + meter("b", 20) + meter("c", 30));
  const [a, b, c] = root.childNodes;
  morph(root, meter("c", 30) + meter("a", 10) + meter("b", 20));
  assert.deepEqual(root.childNodes, [c, a, b]);
});

test("things of a different kind are not bent into each other", () => {
  const root = page(`<p class="note">old</p>`);
  const [note] = root.childNodes;
  morph(root, `<p class="error">new</p><p class="note">old</p>`);
  assert.notEqual(root.childNodes[0], note);
  assert.equal(root.childNodes[1], note);
});

test("attributes are changed, added and taken away", () => {
  const root = page(`<button class="on" aria-selected="true" disabled>x</button>`);
  const [button] = root.childNodes;
  morph(root, `<button class="on low" data-tip="hello">x</button>`);
  assert.equal(root.childNodes[0], button);
  assert.deepEqual(
    button.attributes.sort((a, b) => (a.name < b.name ? -1 : 1)),
    [
      { name: "class", value: "on low" },
      { name: "data-tip", value: "hello" },
    ]
  );
});

test("how a template is indented makes no difference", () => {
  const root = page(`<div><b>1</b><i>2</i></div>`);
  const [b, i] = root.childNodes[0].childNodes;
  morph(root, `<div>\n    <b>1</b>\n    <!-- a note -->\n    <i>2</i>\n  </div>`);
  assert.deepEqual(root.childNodes[0].childNodes, [b, i]);
});

test("a space between words is not indentation", () => {
  const root = page(`<b>12%</b><i>left</i>`);
  morph(root, `<b>12%</b> <i>left</i>`);
  assert.equal(markup(root), `<main><b>12%</b> <i>left</i></main>`);
});

test("a part something else is drawing in is left to it", () => {
  const root = page(`<div class="hover" data-keep><b>empty</b></div>`);
  const [hover] = root.childNodes;
  hover.childNodes[0].childNodes[0].nodeValue = "1:20 pm";
  hover.setAttribute("class", "hover on");
  morph(root, `<div class="hover" data-keep><b>empty</b></div>`);
  assert.equal(markup(hover), `<div class="hover on" data-keep=""><b>1:20 pm</b></div>`);
});

test("a switch follows the setting, whatever was pressed", () => {
  const root = page(`<input class="sw" type="checkbox">`);
  const [sw] = root.childNodes;
  // Pressed, and then refused: the markup never changed, but the switch did.
  sw.checked = true;
  morph(root, `<input class="sw" type="checkbox">`);
  assert.equal(sw.checked, false);
  morph(root, `<input class="sw" type="checkbox" checked>`);
  assert.equal(sw.checked, true);
});

test("a field is left alone while it is being typed in", () => {
  const root = page(`<input class="field" type="time" value="22:00">`);
  const [field] = root.childNodes;
  field.value = "2";
  document.activeElement = field;
  morph(root, `<input class="field" type="time" value="22:00">`);
  assert.equal(field.value, "2");
  document.activeElement = null;
  morph(root, `<input class="field" type="time" value="22:00">`);
  assert.equal(field.value, "22:00");
});

test("whatever came before, the page ends up as the markup says", () => {
  // Seeded, so a failure can be run again.
  let seed = 7;
  const random = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const piece = (depth) => {
    const kind = random(5);
    const inside = depth < 2 ? pieces(depth + 1) : String(random(50));
    if (kind === 0) return `text ${random(9)}`;
    if (kind === 1) return `<p class="note">${inside}</p>`;
    if (kind === 2) return `<div class="card" data-key="k${random(6)}">${inside}</div>`;
    if (kind === 3) return `<button class="btn ${random(2) ? "on" : ""}" ${random(2) ? "disabled" : ""}>${random(9)}</button>`;
    return `<div class="m" data-key="m${random(6)}" style="--f:${random(100)}%">${inside}</div>`;
  };
  const pieces = (depth) => Array.from({ length: random(5) }, () => piece(depth)).join("");
  const root = page();
  for (let round = 0; round < 400; round++) {
    const html = pieces(0);
    morph(root, html);
    assert.equal(markup(root), markup(page(html)), `round ${round}: ${html}`);
  }
});
