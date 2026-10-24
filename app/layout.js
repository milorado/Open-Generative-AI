import './globals.css';
import { Inter } from "next/font/google";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata = {
  title: process.env.NEXT_PUBLIC_STUDIO_NAME || 'TomaClip',
  description: 'AI image, video and audio studio — Seedance, Kling, Wan, FLUX, Nano Banana and more.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className={inter.variable}>{children}</body>
    </html>
  );
}
