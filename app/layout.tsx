import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "BioLens · 自然博物识别图鉴",
  description:
    "基于多模态视觉大模型（Gemma 4 / Gemini 3 / Gemini 4）深度思考与 iNaturalist 权威库核验的动植物与真菌识别智能体。",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="h-full antialiased" suppressHydrationWarning>
      <head>
        {/* Restore an explicit preference before the first paint. */}
        <script dangerouslySetInnerHTML={{ __html: `
          try {
            const theme = localStorage.getItem("biolens.theme");
            if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
          } catch {}
        ` }} />
      </head>
      <body className="min-h-full selection:bg-pine/20 selection:text-ink">
        {children}
      </body>
    </html>
  );
}
