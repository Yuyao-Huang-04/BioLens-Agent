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
  themeColor: "#FAF9F6",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="min-h-full bg-[#FAF9F6] text-[#1B241E] selection:bg-[#1E4D36]/15 selection:text-[#1E4D36]">
        {children}
      </body>
    </html>
  );
}
