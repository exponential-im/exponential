import "~/styles/globals.css";
import { GeistSans } from "geist/font/sans";
import { fontVariables } from '~/lib/fonts';
import { type Metadata } from "next";
import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import { ColorSchemeScript, MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { GoogleAnalytics } from '@next/third-parties/google';
import { TRPCReactProvider } from "~/trpc/react";
import { ThemeProvider } from '~/providers/ThemeProvider';
import { mantineTheme } from '~/styles/mantineTheme';
import { themes } from '~/config/themes';
import { getThemeDomain } from '~/config/site';
import { ThemeInitScript } from '~/app/_components/layout/ThemeInitScript';
import { DesktopChromeScript } from '~/app/_components/layout/DesktopChromeScript';
import { PublicAnalytics } from '~/app/_components/layout/PublicAnalytics';
import { SignedOutHeader } from '~/app/_components/layout/SignedOutHeader';
import { PRODUCT_NAME } from '~/lib/brand';
import { getPublicBaseUrlFromEnv } from '~/lib/urls';

const domain = getThemeDomain();

export const metadata: Metadata = {
  metadataBase: new URL(getPublicBaseUrlFromEnv()),
  title: themes[domain].branding.title,
  description: themes[domain].branding.description,
  icons: themes[domain].branding.icons,
  alternates: {
    canonical: './',
  },
};

/**
 * Root layout for the public docs. It draws what a signed-out visitor saw
 * when the docs lived in the (sidemenu) group (the same head scripts, theme
 * and Mantine setup, and the signed-out header), but it reads no session.
 * That keeps `/docs` static, so the CDN serves it.
 *
 * Signed-in readers never get this layout: the middleware rewrites their
 * docs requests to `(sidemenu)/app-docs`, inside the app shell. See
 * `~/lib/docs/routes`.
 */
export default function PublicDocsRootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" data-mantine-color-scheme="dark" className={`${GeistSans.variable} ${fontVariables} h-full`} suppressHydrationWarning>
      <head>
        <ThemeInitScript />
        <ColorSchemeScript defaultColorScheme="dark" />
        <DesktopChromeScript />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1" />
        <link rel="manifest" href="/manifest.webmanifest" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content={PRODUCT_NAME} />
      </head>
      <body className="h-full bg-background-primary">
        <ThemeProvider domain={domain}>
          {/* DocsFeedback posts through tRPC; it works signed out. */}
          <TRPCReactProvider>
            <MantineProvider defaultColorScheme="dark" theme={mantineTheme}>
              <ModalsProvider>
                <Notifications position="top-right" zIndex={2000} />
                <div className="min-h-screen bg-background-primary text-text-primary">
                  <SignedOutHeader />
                  <main className="pt-16">{children}</main>
                </div>
                <PublicAnalytics />
                {process.env.NEXT_PUBLIC_GA_ID && (
                  <GoogleAnalytics gaId={process.env.NEXT_PUBLIC_GA_ID} />
                )}
              </ModalsProvider>
            </MantineProvider>
          </TRPCReactProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
