import { Suspense } from "react";
import localFont from "next/font/local";
import MarketingTracker from "@/components/MarketingTracker";
import MetaPixel from "@/components/MetaPixel";
import GoogleAnalytics from "@/components/GoogleAnalytics";
import { isCanonicalProductionEnv } from "@/lib/app-env";
import "./globals.css";

const inter = localFont({
  src: "./fonts/InterVariable.woff2",
  variable: "--font-inter",
  weight: "100 900",
  style: "normal",
  display: "swap",
});

export const viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export function generateMetadata() {
  const isProd = isCanonicalProductionEnv();

  return {
    title: "Back2Me Global — The World's Smartest Lost & Found Platform",
    description:
      "Protect your loved ones and valuables with smart QR tags. No apps, no batteries. Just a direct line back to you. Join the global recovery network.",
    keywords: "lost and found, QR tag, pet tag, luggage tag, recovery, Back2Me",
    manifest: "/site.webmanifest",
    ...(!isProd
      ? {
          robots: {
            index: false,
            follow: false,
            nocache: true,
            googleBot: {
              index: false,
              follow: false,
              noimageindex: true,
            },
          },
        }
      : {}),
  };
}

export default function RootLayout({ children }) {
  const enableProductionAnalytics = isCanonicalProductionEnv();

  return (
    <html lang="en" className={inter.variable}>
      <body>
        {enableProductionAnalytics && (
          <Suspense fallback={null}>
            <MetaPixel />
            <GoogleAnalytics gaId="G-X9JXKC83C5" />
          </Suspense>
        )}
        <MarketingTracker />
        {children}
      </body>
    </html>
  );
}
