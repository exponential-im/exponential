import type { ReactNode } from "react";
import { getDocsNavigation, getDocsSearchIndex } from "~/lib/docs/getDoc";
import { DocsMobileBar } from "./DocsMobileBar";
import { DocsNavProvider } from "./DocsNavProvider";
import { DocsSearch } from "./DocsSearch";
import { DocsSidebar } from "./DocsSidebar";

/**
 * The docs frame: sidebar, mobile bar, search, and the page beside them.
 *
 * Two routes render it. The public docs (`src/app/(docs)/docs`) are static
 * and sit under a fixed signed-out header. Signed-in readers are rewritten by
 * the middleware to the in-app copy (`src/app/(sidemenu)/app-docs`), which
 * sits inside the app shell and fills its padded main area. `inApp` picks the
 * layout for each.
 */
export function DocsShell({ inApp, children }: { inApp: boolean; children: ReactNode }) {
  const nav = getDocsNavigation();
  const searchIndex = getDocsSearchIndex();

  return (
    <DocsNavProvider nav={nav} searchIndex={searchIndex} inApp={inApp}>
      <div className={`flex flex-col lg:flex-row ${inApp ? "-m-4 min-h-screen lg:-m-8" : "min-h-[calc(100vh-4rem)]"}`}>
        <DocsSidebar />
        <DocsMobileBar />
        <div className="flex min-w-0 flex-1">{children}</div>
      </div>
      <DocsSearch />
    </DocsNavProvider>
  );
}
