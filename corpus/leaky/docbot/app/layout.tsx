import { ClerkProvider } from "@clerk/nextjs";

export const metadata = { title: "Docbot", description: "Ask your documents anything" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClerkProvider>
      <html lang="en">
        <body>{children}</body>
      </html>
    </ClerkProvider>
  );
}
