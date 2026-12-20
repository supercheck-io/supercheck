import './global.css';
import { OG_IMAGE } from "../lib/assets";
import { RootProvider } from 'fumadocs-ui/provider/next';
import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import SearchDialogWrapper from '../components/search';
import { SiteAnalytics } from '../components/site-analytics';
import type { Metadata } from 'next';


export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_APP_URL || 'https://supercheck.io'
  ),
  title: {
    default: 'Supercheck: open-source testing, monitoring and AI SRE',
    template: '%s | Supercheck',
  },
  description: 'Playwright and k6 testing, uptime and synthetic monitoring, AI incident investigation and status pages on Supercheck Cloud. Open source. Start free.',
  applicationName: 'Supercheck',
  openGraph: {
    title: 'Supercheck',
    description: 'Playwright and k6 testing, uptime and synthetic monitoring, AI incident investigation and status pages on Supercheck Cloud. Open source. Start free.',
    siteName: 'Supercheck',
    type: 'website',
    images: [
      {
        url: OG_IMAGE,
        width: 1200,
        height: 630,
        alt: 'Supercheck - Open-source testing, monitoring, and AI SRE — as code',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Supercheck',
    description: 'Playwright and k6 testing, uptime and synthetic monitoring, AI incident investigation and status pages on Supercheck Cloud. Open source. Start free.',
    images: [OG_IMAGE],
  },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable} font-sans`} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <RootProvider
          search={{ SearchDialog: SearchDialogWrapper }}
          theme={{
            defaultTheme: 'light',
            enableSystem: true,
          }}
        >
          <SiteAnalytics />
          {children}
        </RootProvider>
      </body>
    </html>
  );
}
