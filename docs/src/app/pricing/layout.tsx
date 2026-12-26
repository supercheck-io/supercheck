import type { Metadata } from 'next';
import catalog from '../../../../app/src/lib/billing/plan-catalog.json';
import { OG_IMAGE } from "../../lib/assets";

const TITLE = 'Supercheck Cloud pricing: testing, monitoring and AI SRE';
const price = (plan: 'plus' | 'pro') => `$${catalog[plan].monthlyPriceCents / 100}`;
const DESCRIPTION = `Supercheck Cloud has a Free plan, then ${price('plus')} a month on Plus and ${price('pro')} on Pro. Compare limits and overage rates. ${catalog.trial.durationDays}-day free trial, no card required.`;

export const metadata: Metadata = {
    title: { absolute: TITLE },
    description: DESCRIPTION,
    alternates: { canonical: '/pricing' },
    openGraph: {
        title: TITLE,
        description: DESCRIPTION,
        url: '/pricing',
        siteName: 'Supercheck',
        type: 'website',
        images: [OG_IMAGE],
    },
    twitter: {
        card: 'summary_large_image',
        title: TITLE,
        description: DESCRIPTION,
        images: [OG_IMAGE],
    },
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
    return children;
}
