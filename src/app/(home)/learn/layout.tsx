import { FooterSection, MarketingHeader } from "~/app/_components/home";

export default function LearnLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="mkt min-h-screen bg-background-primary text-text-primary">
      <MarketingHeader mobileNav />

      <main>{children}</main>

      <FooterSection />
    </div>
  );
}
