import "./globals.css";
import type { Metadata } from "next";
import { IBM_Plex_Sans } from "next/font/google";
import AutoLogout from "@/components/AutoLogout";
import ToastProvider from "@/components/ToastProvider";
import PreferencesProvider from "@/components/PreferencesProvider";
import EnvironmentBanner from "@/components/EnvironmentBanner";
import { AuthPreferenceControls } from "@/components/PreferenceControls";

// Self-hosted by Next at build time: the browser never contacts Google.
const plexSans = IBM_Plex_Sans({
  weight: ["400", "500", "600", "700"],
  subsets: ["latin"],
  display: "swap",
  variable: "--font-ibm-plex-sans",
});

export const metadata: Metadata = {
  title: "StockPro",
  description: "Inventory management console",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      data-theme="light"
      className={plexSans.variable}
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{var t=localStorage.getItem('stockpro-theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;var l=localStorage.getItem('stockpro-locale');if(l==='en'||l==='fr'||l==='nl'){document.documentElement.lang=l;document.documentElement.dataset.locale=l}}catch(e){}",
          }}
        />
      </head>
      <body>
        <PreferencesProvider>
          <EnvironmentBanner />
          <AuthPreferenceControls />
          <ToastProvider>
            <AutoLogout />
            {children}
          </ToastProvider>
        </PreferencesProvider>
      </body>
    </html>
  );
}
