import { NudgeUnsubscribe } from "@/components/email/nudge-unsubscribe";

export const metadata = {
  title: "Unsubscribe | Supercheck",
  robots: { index: false, follow: false },
};

export default async function EmailUnsubscribePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex items-center justify-center p-4">
      <div className="max-w-2xl w-full bg-white dark:bg-gray-900 rounded-lg shadow-sm border dark:border-gray-800 p-8">
        <NudgeUnsubscribe token={token} />
      </div>
    </div>
  );
}
