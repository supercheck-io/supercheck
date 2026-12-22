import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '../../lib/layout.shared';
import { JsonLd } from "../../components/json-ld";
import { breadcrumbJsonLd, pageMetadata } from "../../lib/page-metadata";

export const metadata: Metadata = pageMetadata({
  title: "Support | Supercheck",
  description: "Get help with Supercheck: documentation, email support, GitHub issues and discussions, and private security reports.",
  path: "/support",
});

const link = "text-fd-primary hover:underline";

export default function SupportPage() {
    return (
        <div className="min-h-screen bg-fd-background">
            <JsonLd data={breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Support", path: "/support" }])} />
            <SiteHeader />

            <main className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 md:py-16">
                <h1 className="mb-8 text-3xl font-bold tracking-tight sm:text-4xl">Support</h1>

                <div className="leading-7">
                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">Email</h2>
                        <p className="mb-4">
                            Write to <a href="mailto:hello@supercheck.io" className={link}>hello@supercheck.io</a> for
                            account, billing and product questions. Include your organization name and, for a problem,
                            what you did and what you saw.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">Documentation</h2>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li><Link href="/docs/app/welcome" className={`${link} inline-block`}>Getting started</Link></li>
                            <li><Link href="/docs/mcp" className={`${link} inline-block`}>Connect an AI assistant (MCP)</Link></li>
                            <li><Link href="/docs/cli/commands" className={`${link} inline-block`}>CLI commands</Link></li>
                        </ul>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">Bugs and questions</h2>
                        <p className="mb-4">
                            Report bugs in <a href="https://github.com/supercheck-io/supercheck/issues" className={link}>GitHub issues</a> and
                            ask questions in <a href="https://github.com/supercheck-io/supercheck/discussions" className={link}>GitHub Discussions</a>.
                            Leave out secrets and personal data.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">Security</h2>
                        <p className="mb-4">
                            Report vulnerabilities privately, as described on the <Link href="/security" className={link}>security page</Link>.
                        </p>
                    </section>
                </div>
                <nav aria-label="Legal and pricing" className="mt-12 flex flex-wrap gap-x-6 gap-y-3 border-t border-fd-border pt-6 text-sm text-fd-muted-foreground">
                    <Link href="/terms" className="inline-flex min-h-6 items-center hover:text-fd-foreground hover:underline">Terms of Service</Link>
                    <Link href="/privacy" className="inline-flex min-h-6 items-center hover:text-fd-foreground hover:underline">Privacy Policy</Link>
                    <Link href="/security" className="inline-flex min-h-6 items-center hover:text-fd-foreground hover:underline">Security</Link>
                    <Link href="/pricing" className="inline-flex min-h-6 items-center hover:text-fd-foreground hover:underline">Cloud pricing</Link>
                </nav>
            </main>
        </div>
    );
}
