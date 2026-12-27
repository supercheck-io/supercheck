import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Explainer } from "../src/components/mdx/explainer.tsx";
import { buildScenarioView, keyItems } from "../src/lib/explainer.ts";
import { onCallExplainer } from "../src/lib/on-call-explainer.ts";

const views = (wait: number) =>
  onCallExplainer.scenarios.map((scenario) => buildScenarioView(scenario, wait, onCallExplainer.startMinute));

test("every scenario at every wait has times in order", () => {
  for (const wait of onCallExplainer.waits) {
    for (const view of views(wait)) {
      const minutes = view.moments.map((moment) => moment.minute);
      assert.deepEqual(minutes, [...minutes].sort((a, b) => a - b), `${view.id} at ${wait}`);
      for (const row of view.rows) {
        for (const bar of row.bars) {
          assert.ok(bar.to >= bar.from, `${bar.label} ends before it starts in ${view.id} at ${wait}`);
          assert.ok(bar.left >= 0 && bar.left <= 100 && bar.width >= 0, `${bar.label} is off the axis in ${view.id} at ${wait}`);
        }
      }
    }
  }
});

test("nobody rings after an acknowledge, at every wait", () => {
  for (const wait of onCallExplainer.waits) {
    for (const view of views(wait)) {
      const ack = view.moments.find((moment) => /acknowledges/i.test(moment.text));
      if (!ack) continue;
      for (const bar of view.rows.flatMap((row) => row.bars)) {
        if (bar.tone === "alert") {
          assert.ok(bar.to <= ack.minute, `${bar.label} rings past the acknowledge in ${view.id} at ${wait}`);
        }
      }
    }
  }
});

test("the first scenario renders to HTML, including the default choice and one live region", () => {
  const html = renderToStaticMarkup(createElement(Explainer, onCallExplainer));
  assert.match(html, /aria-pressed="true"[^>]*>Priya sleeps through it</);
  assert.ok(html.includes("Priya resolves the incident."));
  assert.ok(html.includes("Sam acknowledges; all ringing stops."));
  assert.equal(html.match(/aria-live="polite"/g)?.length, 1);
});

test("all colours used are in the key", () => {
  for (const wait of onCallExplainer.waits) {
    for (const view of views(wait)) {
      const keys = new Set(view.key.map((item) => item.tone));
      assert.deepEqual(view.key, keyItems(view.tones));
      for (const bar of view.rows.flatMap((row) => row.bars)) {
        assert.ok(keys.has(bar.tone), `${bar.tone} is missing from the key in ${view.id}`);
      }
    }
  }
  const html = renderToStaticMarkup(createElement(Explainer, onCallExplainer));
  for (const item of keyItems(["alert", "quiet"])) assert.ok(html.includes(item.label));
});

test("every list line and word-list definition is at most 12 words", () => {
  const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;
  for (const scenario of onCallExplainer.scenarios) {
    for (const moment of scenario.moments) assert.ok(words(moment.text) <= 12, moment.text);
  }
  for (const entry of onCallExplainer.glossary) {
    assert.ok(words(entry.definition) <= 12, entry.definition);
  }
});
