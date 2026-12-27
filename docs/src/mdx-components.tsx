import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import { Callout } from "fumadocs-ui/components/callout";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { Card, Cards } from "fumadocs-ui/components/card";
import { TypeTable } from "fumadocs-ui/components/type-table";
import { Accordion, Accordions } from "fumadocs-ui/components/accordion";
import { Mermaid } from "./components/mdx/mermaid";
import { DiagramEmbed } from "./components/mdx/diagram-embed";
import { DemoVideo } from "./components/mdx/demo-video";
import { AlertTiming } from "./components/mdx/alert-timing";
import { Explainer } from "./components/mdx/explainer";
import { Walkthrough } from "./components/mdx/walkthrough";
import { APIPage } from "./components/api-page";
import { Brand, BrandMark, Brands } from "./components/mdx/brands";
import { K6Mark, PlaywrightMark } from "./components/landing/tool-logos";
import * as icons from "lucide-react";

// use this function to get MDX components, you will need it for rendering MDX
export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...(icons as unknown as MDXComponents),
    ...defaultMdxComponents,
    Callout,
    Steps,
    Step,
    Tabs,
    Tab,
    Cards,
    Card,
    Accordion,
    Accordions,
    TypeTable,
    Mermaid,
    DiagramEmbed,
    DemoVideo,
    AlertTiming,
    Explainer,
    Walkthrough,
    APIPage,
    OpenAPIPage: APIPage,
    Brand,
    BrandMark,
    Brands,
    // Brand marks the app uses as type icons: Playwright (synthetic monitors, Playwright jobs) and k6 (performance tests, k6 jobs).
    PlaywrightMark,
    K6Mark,
    ...components,
  };
}

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
