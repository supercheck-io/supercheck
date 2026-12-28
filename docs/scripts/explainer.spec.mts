import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Explainer } from "../src/components/mdx/explainer.tsx";
import { buildScenarioView, keyItems, type ExplainerContent } from "../src/lib/explainer.ts";
import { onCallExplainer, onCallLandingExplainer } from "../src/lib/on-call-explainer.ts";
import { incidentsExplainer, maintenanceExplainer, monitorExplainer, statusPageExplainer, welcomeExplainer } from "../src/lib/page-explainers.ts";

const explainers: { name: string; content: ExplainerContent; compact?: boolean }[] = [
  { name: "on-call", content: onCallExplainer },
  { name: "on-call on the landing page", content: onCallLandingExplainer },
  { name: "welcome", content: welcomeExplainer, compact: true },
  { name: "monitor", content: monitorExplainer, compact: true },
  { name: "maintenance", content: maintenanceExplainer, compact: true },
  { name: "incidents", content: incidentsExplainer, compact: true },
  { name: "status pages", content: statusPageExplainer, compact: true },
];

const waitsOf = (content: ExplainerContent) => content.waits ?? [content.defaultWait ?? 5];
const viewsOf = (content: ExplainerContent, wait: number) =>
  content.scenarios.map((scenario) => buildScenarioView(scenario, wait, content.startMinute, content.keyLabels));
const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;
const htmlText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "&#x27;").replaceAll('"', "&quot;");

test("every scenario at every wait has times in order", () => {
  for (const { name, content } of explainers) {
    for (const wait of waitsOf(content)) {
      for (const view of viewsOf(content, wait)) {
        const minutes = view.moments.map((moment) => moment.minute);
        assert.deepEqual(minutes, [...minutes].sort((a, b) => a - b), `${name}/${view.id} at ${wait}`);
        for (const row of view.rows) {
          for (const bar of row.bars) {
            assert.ok(bar.to >= bar.from, `${name}: ${bar.label} ends before it starts in ${view.id}`);
            assert.ok(bar.left >= 0 && bar.left <= 100 && bar.width >= 0, `${name}: ${bar.label} is off the axis`);
          }
        }
      }
    }
  }
});

test("nobody rings after an acknowledge, at every wait", () => {
  for (const wait of waitsOf(onCallExplainer)) {
    for (const view of viewsOf(onCallExplainer, wait)) {
      const ack = view.moments.find((moment) => /acknowledges/i.test(moment.text));
      if (!ack) continue;
      for (const bar of view.rows.flatMap((row) => row.bars)) {
        if (bar.tone === "alert") assert.ok(bar.to <= ack.minute, `${bar.label} rings past the acknowledge in ${view.id}`);
      }
    }
  }
});

test("the first scenario of each explainer renders to HTML with one live region", () => {
  for (const { name, content } of explainers) {
    const html = renderToStaticMarkup(createElement(Explainer, content));
    const first = content.scenarios[0]!;
    for (const moment of first.moments) assert.ok(html.includes(htmlText(moment.text)), `${name}: ${moment.text}`);
    const defaultId = content.defaultScenarioId ?? first.id;
    const defaultLabel = content.scenarios.find((scenario) => scenario.id === defaultId)!.label;
    if (content.scenarios.length > 1) {
      assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${defaultLabel}<`), name);
    } else {
      assert.ok(!html.includes("aria-pressed"), `${name} has no choice buttons`);
    }
    assert.equal(html.match(/aria-live="polite"/g)?.length, 1, `${name} has one live region`);
  }
});

test("all colours used are in the key", () => {
  for (const { name, content } of explainers) {
    for (const wait of waitsOf(content)) {
      for (const view of viewsOf(content, wait)) {
        const keys = new Set(view.key.map((item) => item.tone));
        assert.deepEqual(view.key, keyItems(view.tones, content.keyLabels), name);
        for (const bar of view.rows.flatMap((row) => row.bars)) {
          assert.ok(keys.has(bar.tone), `${bar.tone} is missing from the key in ${name}/${view.id}`);
        }
      }
    }
    const html = renderToStaticMarkup(createElement(Explainer, content));
    const tones = [...new Set(viewsOf(content, waitsOf(content)[0]!).flatMap((view) => view.tones))];
    for (const item of keyItems(tones, content.keyLabels)) assert.ok(html.includes(htmlText(item.label)), `${name}: ${item.label}`);
  }
});

test("the landing page story promises no phone alarm", () => {
  const shown = onCallLandingExplainer.scenarios.flatMap((s) => [...s.rows, ...s.bars].map((item) => item.label).concat(s.moments.map((m) => m.text)));
  assert.doesNotMatch(shown.join("\n"), /phone|\bring/i);
});

test("on-call lines and word list are at most 12 words", () => {
  for (const scenario of onCallExplainer.scenarios) {
    for (const moment of scenario.moments) assert.ok(words(moment.text) <= 12, moment.text);
  }
  for (const entry of onCallExplainer.glossary ?? []) assert.ok(words(entry.definition) <= 12, entry.definition);
});

test("the page explainers stay small and use no wait control, word list or link", () => {
  for (const { name, content, compact } of explainers) {
    if (!compact) continue;
    assert.ok(content.scenarios.length <= 3, `${name} choices`);
    assert.equal(content.waits, undefined, `${name} wait control`);
    assert.equal(content.glossary, undefined, `${name} word list`);
    assert.equal(content.link, undefined, `${name} link`);
    for (const scenario of content.scenarios) {
      assert.ok(scenario.rows.length <= 4, `${name}/${scenario.id} rows`);
      assert.ok(scenario.moments.length <= 5, `${name}/${scenario.id} moments`);
      for (const moment of scenario.moments) assert.ok(words(moment.text) <= 10, `${name}: ${moment.text}`);
    }
    const html = renderToStaticMarkup(createElement(Explainer, content));
    assert.ok(!html.includes("<select"), `${name} has no wait control`);
    assert.ok(html.includes("Colour key"), `${name} has a key`);
  }
});

test("the step buttons come before the timeline, and every step can be picked", () => {
  for (const { name, content } of explainers) {
    const html = renderToStaticMarkup(createElement(Explainer, content));
    const steps = html.indexOf('aria-label="Steps"');
    assert.ok(steps > 0 && steps < html.indexOf('aria-label="Colour key"'), `${name} controls on top`);
    for (const label of ["Back", "Next", "Reset"]) assert.match(html.slice(steps), new RegExp(`</svg><span[^>]*>${label}</span></button>`), `${name} ${label}`);
    const picks = html.split("<ol").slice(1).join("").match(/<button/g)?.length;
    assert.equal(picks, content.scenarios.reduce((sum, scenario) => sum + scenario.moments.length, 0), `${name} pickable steps`);
  }
});
