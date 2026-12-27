import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";

import { PAGE_HELP, PageHelp, type PageHelpPage } from "./page-help";

const pages = Object.keys(PAGE_HELP) as PageHelpPage[];

function docsFile(href: string) {
  const slug = href.replace("https://supercheck.io/docs/app/", "").split("#")[0];
  return path.resolve(__dirname, "../../../../docs/content/docs/app", `${slug}.mdx`);
}

describe("PageHelp", () => {
  it.each(pages)("%s shows three short lines and links to an existing docs page", (page) => {
    render(<PageHelp page={page} />);
    fireEvent.click(screen.getByRole("button", { name: /^About / }));
    for (const title of ["What it is", "What it leads to", "Do this first"]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    const link = screen.getByRole("link", { name: "Learn more" });
    expect(fs.existsSync(docsFile(link.getAttribute("href")!))).toBe(true);
  });

  it("opens by keyboard", () => {
    render(<PageHelp page="monitors" />);
    const trigger = screen.getByRole("button", { name: "About monitors" });
    trigger.focus();
    expect(trigger).toHaveFocus();
    // jsdom does not turn Enter into a click: check that it is a real button and nothing cancels the key, then click.
    expect(trigger.tagName).toBe("BUTTON");
    expect(fireEvent.keyDown(trigger, { key: "Enter" })).toBe(true);
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "About monitors" })).toBeInTheDocument();
  });
});

// Every sidebar destination opens the same help: a new link without an entry fails here.
it("covers every page in the sidebar", () => {
  const sidebar = fs.readFileSync(path.resolve(__dirname, "../app-sidebar.tsx"), "utf8");
  const linked = [...new Set([...sidebar.matchAll(/title: NAV\.(\w+)\.title/g)].map((match) => match[1]))];
  expect(linked.length).toBeGreaterThan(10);
  expect(linked.filter((page) => !(page in PAGE_HELP))).toEqual([]);
});
