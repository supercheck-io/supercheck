import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Notification | Supercheck",
  description: "Supercheck alert notification",
};

// Each page asks for a sign-in itself (requireSignIn), so it can come back to its own address.
export default function NotificationLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <div className="min-h-screen bg-background">
      <main className="w-full px-4 sm:px-8 py-4 max-w-screen-2xl mx-auto">
        {children}
      </main>
    </div>
  );
}
