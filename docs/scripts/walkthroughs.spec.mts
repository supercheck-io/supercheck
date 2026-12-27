import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Walkthrough } from "../src/components/mdx/walkthrough.tsx";
import { Explainer } from "../src/components/mdx/explainer.tsx";
import { onCallExplainer } from "../src/lib/on-call-explainer.ts";
import * as explainers from "../src/lib/page-explainers.ts";
import * as walkthroughs from "../src/lib/walkthroughs.ts";

const all = Object.entries(walkthroughs).filter(([name]) => name.endsWith("Walkthrough")) as [string, walkthroughs.WalkthroughContent][];
const words = (text: string) => text.trim().split(/\s+/u).length;

test("every story is short and names only people and systems that have a column", () => {
  for (const [name, { actors, stories }] of all) {
    assert.ok(actors.length >= 2 && actors.length <= 3, `${name}: 2 or 3 columns fit a phone`);
    for (const { id } of actors) assert.ok(stories.some((story) => story.steps.some((step) => step.from === id || step.to === id)), `${name}: ${id} does nothing`);
    assert.equal(new Set(stories.map((story) => story.id)).size, stories.length, name);
    for (const { label, steps } of stories) {
      assert.ok(steps.length >= 3 && steps.length <= 8, `${name}/${label}: 3 to 8 steps`);
      assert.equal(new Set(steps.map((step) => step.text)).size, steps.length, `${name}/${label}: a step is repeated`);
      for (const { from, to, text } of steps) {
        for (const id of to ? [from, to] : [from]) assert.ok(actors.some((actor) => actor.id === id), `${name}: unknown ${id}`);
        assert.notEqual(from, to, `${name}: ${text}`);
        assert.ok(words(text) <= 16, `${name}: too long: ${text}`);
      }
    }
  }
});

test("the page has every step as text before any script runs, and says who does it", () => {
  const html = renderToStaticMarkup(createElement(Walkthrough, walkthroughs.copilotWalkthrough));
  assert.match(html, /You to Copilot: <\/span>You ask it to acknowledge an incident\./u);
  assert.ok(html.indexOf('aria-label="Steps"') < html.indexOf('aria-label="Steps of the story"'), "buttons are on top");
});

test("every story is on a page", () => {
  const pages = join(import.meta.dirname, "..", "content", "docs");
  const text = readdirSync(pages, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".mdx")).map((file) => readFileSync(join(pages, file), "utf8")).join("\n");
  for (const [name] of all) assert.ok(text.includes(`<Walkthrough {...${name}} />`), `${name} is not used`);
});

test("everyone and everything in a story has an icon", () => {
  for (const [, content] of all) renderToStaticMarkup(createElement(Walkthrough, content));
  for (const [name, content] of Object.entries({ ...explainers, onCallExplainer })) if (name.endsWith("Explainer")) renderToStaticMarkup(createElement(Explainer, content as typeof onCallExplainer));
});
