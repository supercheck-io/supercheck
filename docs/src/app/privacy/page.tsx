import { pageMetadata } from "../../lib/page-metadata";
import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '../../lib/layout.shared';

export const metadata: Metadata = pageMetadata({
  title: "Privacy Policy | Supercheck",
  description: "The Supercheck privacy policy: what data we collect, how we use, store and protect it, who processes it, and your rights.",
  path: "/privacy",
});

export default function PrivacyPage() {
    return (
        <div className="min-h-screen bg-fd-background">
            <SiteHeader />

            <main className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 md:py-16">
                <h1 className="mb-4 text-3xl font-bold tracking-tight sm:text-4xl">Privacy Policy</h1>
                <p className="text-fd-muted-foreground mb-8">Last updated: <time dateTime="2027-01-01">January 1, 2027</time></p>

                <div className="leading-7">
                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">1. Introduction</h2>
                        <p className="mb-4">
                            This Privacy Policy describes how Supercheck (&ldquo;we&rdquo;, &ldquo;our&rdquo;, or &ldquo;the Service&rdquo;)
                            collects, uses, and protects your information when you use our testing, monitoring,
                            and AI SRE platform.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">2. Information We Collect</h2>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Account Information</h3>
                        <p className="mb-4">
                            When you create an account, we collect:
                        </p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li>Email address</li>
                            <li>Name (if provided)</li>
                            <li>Profile information from OAuth providers (GitHub, Google, Apple) if used</li>
                        </ul>
                        <p className="mb-4">
                            We also store the campaign tags of the link you signed up from (and the site that referred you) and your optional answer to &quot;How did you hear about us?&quot;, to understand which channels work. We use no cookies or browser storage for this.
                        </p>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Usage Data</h3>
                        <p className="mb-4">
                            We collect usage data to provide and improve the Service:
                        </p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li>Test execution logs and results</li>
                            <li>Monitoring check results</li>
                            <li>Test scripts and configurations you create</li>
                            <li>Screenshots, traces, and videos from test runs</li>
                            <li>Performance metrics from k6 load tests</li>
                            <li>Incident reports, investigation conversations, and evidence from connectors you configure</li>
                        </ul>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Mobile App</h3>
                        <p className="mb-4">
                            If you use the Supercheck mobile app, we store the phone&apos;s name, system and app version, its
                            time zone, when it was last used, your alert settings and the token that lets us send it
                            notifications. We keep the alerts sent to you for 7 days. Signing the phone out deletes its
                            record. The app does not collect your location, contacts or files.
                        </p>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Product Updates</h3>
                        <p className="mb-4">
                            If you sign up for product updates through the form linked from our website, our email list
                            provider collects your email address for us, and we use it only to send occasional news
                            about Supercheck, such as launches and new plans. You confirm the signup by email first,
                            every message has an unsubscribe link, and unsubscribing removes you from the list. This
                            list is separate from your account.
                        </p>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Setup Reminders and Tips</h3>
                        <p className="mb-4">
                            During a free trial we may email you a setup reminder or a tip to help you get started. You can
                            say no when you set up your account, or later with the unsubscribe link in each of these
                            emails. We keep your choice until your account is deleted. We delete the reminder record when
                            your account or the organization is deleted, whichever comes first.
                            Emails about your account, such as when your trial is ending, still go out.
                        </p>

                        <h3 className="mb-3 mt-6 text-xl font-medium">Billing Information</h3>
                        <p className="mb-4">
                            For cloud-hosted paid plans, payment information is processed by our payment provider.
                            We do not store credit card details directly.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">3. How We Use Your Information</h2>
                        <p className="mb-4">We use your information to:</p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li>Provide and operate the Service</li>
                            <li>Execute tests and monitoring checks you configure</li>
                            <li>Send alerts and notifications you have set up</li>
                            <li>Process AI-assisted test creation, fixes, failure analysis, and SRE investigations</li>
                            <li>Track usage for billing purposes (cloud plans)</li>
                            <li>Communicate important updates about the Service</li>
                            <li>Help you get started during a free trial, including by email</li>
                            <li>Improve and secure the Service</li>
                        </ul>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">4. Data Retention</h2>
                        <p className="mb-4">
                            Standard Cloud plan retention periods depend on the type of data:
                        </p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li><strong>Playground artifacts:</strong> 24 hours</li>
                            <li><strong>Monitor raw data:</strong> 7 days on Plus; 30 days on Pro</li>
                            <li><strong>Hourly aggregated metrics:</strong> 30 days on Plus; 90 days on Pro</li>
                            <li><strong>Daily uptime history:</strong> 90 days on every plan</li>
                            <li><strong>Job run history:</strong> 30 days on Plus; 90 days on Pro</li>
                        </ul>
                        <p className="mb-4">
                            Enterprise and self-hosted retention settings may differ. You may request deletion
                            of your account and associated data at any time.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">5. Data Sharing</h2>
                        <p className="mb-4">
                            We share data with third parties only as necessary to provide the Service:
                        </p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li><strong>Authentication providers:</strong> GitHub, Google, Apple for OAuth sign-in</li>
                            <li><strong>AI services:</strong> Inputs you submit or authorize for test generation, analysis, and
                                investigations, such as test code, logs, error messages, and selected connector evidence.
                                Avoid including secrets in these inputs.</li>
                            <li><strong>Payment processor:</strong> For subscription billing</li>
                            <li><strong>Email delivery provider:</strong> Receives your email address and the content of the emails we send you, such as sign-in, alert, trial and setup emails, to deliver them</li>
                            <li><strong>Email list provider:</strong> Stores the email addresses of people who sign up for product updates and sends those updates</li>
                            <li><strong>Notification services:</strong> Email, Slack, Discord, Telegram, Microsoft Teams, and webhooks for alerts you configure</li>
                            <li><strong>Mobile notifications:</strong> If you turn on notifications in the mobile app, Expo and
                                then Apple or Google receive the notification token and the text of each alert so they can
                                deliver it. You can hide the details of alerts in the app.</li>
                            <li><strong>Phone calls:</strong> If you add your phone number for on-call, Twilio receives it when we
                              call you, with what the call says: the title and severity of the incident, the name of the
                              project and, if someone already has the incident, that person's name. We store the number
                              encrypted, apart from its last two digits, until you remove it or delete your account.
                              A keyed hash of the number, used to limit calls, is kept for up to 40 days after the call.</li>
                            <li><strong>Support tools:</strong> Account details and support conversations when support chat is enabled</li>
                            <li><strong>Customer relationship management:</strong> Attio receives your name, email address,
                                organization name and sign-up date so we can manage our relationship with you</li>
                            <li><strong>Error and performance monitoring:</strong> Sentry receives diagnostic data from the
                                hosted cloud service so we can find and fix problems: error reports, performance
                                timings, and service logs, scrubbed to remove secrets, email addresses, and URLs. When an
                                error occurs in the web app, it may also receive a short recording of the screen with all
                                text and form inputs masked and images blocked. We do not send request contents,
                                cookies, test scripts, or run output. Scrubbing is automated and best effort.</li>
                            <li><strong>Product analytics:</strong> PostHog, hosted in the EU (Frankfurt), receives page views on our
                                website and in the hosted web app, and a few named steps such as viewing pricing, starting or
                                finishing sign-up, creating a monitor, test or job, and starting checkout. Page addresses are sent
                                without query strings and with IDs removed, along with campaign tags (such as utm_source) and
                                the referring website. We do not send check content, results, the URLs you test, variables,
                                headers, logs or screenshots, we do not record sessions, and we do not send your name, email
                                address or account ID. Events pass through our own servers on the way to PostHog. PostHog uses
                                your IP address and basic browser details (browser, operating system, screen size, language and
                                time zone) only to count unique visitors with a hash that changes daily, and does not store your
                                IP address. Nothing loads when your browser sends Do Not Track or Global Privacy Control. We
                                rely on our legitimate interest in learning which pages and channels lead to sign-ups.</li>
                            <li><strong>AI assistants you connect:</strong> When you connect an AI assistant such as ChatGPT
                                or Claude to Supercheck through MCP, the assistant&apos;s provider receives the results of the
                                tools you or the assistant call, under that provider&apos;s own privacy policy. The assistant
                                sees only the project you approved, and you can disconnect it at any time under
                                Connected apps in the user menu.</li>
                        </ul>
                        <p className="mb-4">
                            We do not sell your personal information to third parties.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">6. Self-Hosted Deployments</h2>
                        <p className="mb-4">
                            Self-hosted operators control their deployment and storage. Enabled integrations send
                            selected data to the AI, authentication, notification, or support providers they configure.
                            We do not have access to self-hosted application data unless it is shared with us for support.
                            Self-hosted deployments send nothing to Sentry or PostHog. If you use the mobile app with a
                            self-hosted server, that server stores the phone&apos;s record and alerts, not us. Alerts still
                            reach your phone through Expo and then Apple or Google.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">7. Security</h2>
                        <p className="mb-4">
                            We implement security measures to protect your data:
                        </p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li>Encryption in transit (HTTPS/TLS)</li>
                            <li>Encrypted storage for sensitive data like API keys and credentials</li>
                            <li>Role-based access control within organizations</li>
                            <li>Regular security reviews</li>
                        </ul>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">8. Your Rights</h2>
                        <p className="mb-4">You have the right to:</p>
                        <ul className="mb-4 list-disc space-y-2 pl-6">
                            <li>Access your personal data</li>
                            <li>Correct inaccurate data</li>
                            <li>Request deletion of your data</li>
                            <li>Export your data</li>
                            <li>Withdraw consent where applicable</li>
                        </ul>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">9. Cookies</h2>
                        <p className="mb-4">
                            We use essential cookies for session management and authentication.
                            We do not use third-party tracking cookies. Product analytics set no cookies. Their only browser
                            storage is a marker in session storage, deleted when you close the tab, so that reloading the
                            welcome page does not count a signup twice.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">10. Open Source</h2>
                        <p className="mb-4">
                            Supercheck core is open source under AGPL-3.0-only. You can review how data is handled by
                            examining our{' '}
                            <a href="https://github.com/supercheck-io/supercheck" className="text-fd-primary hover:underline">
                                source code on GitHub
                            </a>.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">11. Changes to This Policy</h2>
                        <p className="mb-4">
                            We may update this Privacy Policy from time to time. We will notify users of
                            significant changes via email or through the Service.
                        </p>
                    </section>

                    <section className="mb-10">
                        <h2 className="text-2xl font-semibold mb-4">12. Contact</h2>
                        <p className="mb-4">
                            For privacy-related questions, please contact us at{' '}
                            <a href="mailto:hello@supercheck.io" className="text-fd-primary hover:underline">
                                hello@supercheck.io
                            </a>.
                        </p>
                    </section>
                </div>
                <nav aria-label="Legal and pricing" className="mt-12 flex flex-wrap gap-x-6 gap-y-3 border-t border-fd-border pt-6 text-sm text-fd-muted-foreground">
                    <Link href="/terms" className="hover:text-fd-foreground hover:underline">Terms of Service</Link>
                    <Link href="/privacy" className="hover:text-fd-foreground hover:underline">Privacy Policy</Link>
                    <Link href="/pricing" className="hover:text-fd-foreground hover:underline">Cloud pricing</Link>
                </nav>
            </main>
        </div>
    );
}
