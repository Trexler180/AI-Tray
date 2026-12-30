import assert from "node:assert/strict";
import test from "node:test";
import { takeTurns } from "../src/turns.js";

// Collections that end when told to, and a list of what each was after.
function collections() {
  const asked = [];
  const ends = [];
  const turns = takeTurns((all) => {
    asked.push(all);
    return new Promise((resolve, reject) => ends.push({ resolve, reject }));
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  return { asked, ends, settle, ...turns };
}

test("asking again while collecting joins in", async () => {
  const { ask, asked, ends, current, settle } = collections();
  assert.equal(ask(), ask());
  ends[0].resolve();
  await settle();
  assert.equal(current(), null);
  ask(true);
  assert.equal(ask(true), ask(), "everything covers whatever else is asked");
  assert.deepEqual(asked, [false, true]);
});

test("a press during a quick collection runs a full one after it, once", async () => {
  const { ask, asked, ends, current, settle } = collections();
  ask();
  let pressed = 0;
  for (let i = 0; i < 3; i++) ask(true).then(() => pressed++);
  ask();
  await settle();
  assert.deepEqual(asked, [false], "not beside it");
  ends[0].resolve();
  await settle();
  assert.deepEqual(asked, [false, true]);
  assert.equal(pressed, 0, "the press waits for its own");
  ask(true);
  ends[1].resolve();
  await settle();
  assert.deepEqual(asked, [false, true], "and that is the end of it");
  assert.equal(pressed, 3);
  assert.equal(current(), null);
});

test("a collection that fails doesn't swallow the press behind it", async () => {
  const { ask, asked, ends, settle } = collections();
  ask().catch(() => {});
  ask(true);
  ends[0].reject(new Error("offline"));
  await settle();
  assert.deepEqual(asked, [false, true]);
});

// Using a reset waits for the collection under way and then asks for another.
test("whoever waited for the first and asks again doesn't lose the press", async () => {
  const { ask, asked, ends, current, settle } = collections();
  ask();
  current().then(() => ask());
  ask(true);
  for (let i = 0; i < 3; i++) {
    ends[i]?.resolve();
    await settle();
  }
  assert.equal(asked.filter(Boolean).length, 1);
  assert.equal(current(), null);
});
