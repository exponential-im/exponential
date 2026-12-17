import type { ReactNode } from "react";
import { DocsShell } from "~/app/_components/docs/DocsShell";

export default function PublicDocsLayout({ children }: { children: ReactNode }) {
  return <DocsShell inApp={false}>{children}</DocsShell>;
}
