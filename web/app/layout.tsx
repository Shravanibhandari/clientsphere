import "./globals.css";
export const metadata = { title: "ClientSphere", description: "CRM" };
export default function Root({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
