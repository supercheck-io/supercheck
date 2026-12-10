import type { Metadata } from 'next';
import { OG_IMAGE } from "../../lib/assets";

export const metadata: Metadata = {
    title: { absolute: 'Pricing | Supercheck' },
    description: 'Supercheck Cloud plans, included usage and overage rates. Start with a 30-day free trial, no card required.',
    alternates: { canonical: '/pricing' },
    openGraph: {
        title: 'Pricing | Supercheck',
        description: 'Supercheck Cloud plans, included usage and overage rates. Start with a 30-day free trial, no card required.',
        url: '/pricing',
        siteName: 'Supercheck',
        type: 'website',
        images: [OG_IMAGE],
    },
    twitter: {
        card: 'summary_large_image',
        title: 'Pricing | Supercheck',
        description: 'Supercheck Cloud plans, included usage and overage rates. Start with a 30-day free trial, no card required.',
        images: [OG_IMAGE],
    },
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
    return children;
}
