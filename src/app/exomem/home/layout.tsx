import type { ReactNode } from "react";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { cloudHomeChannelEnabled } from "@/lib/exomem-hosted/cloud-home-mcp";
import { cloudCollectionsEnabled, cloudLibraryEnabled } from "@/lib/exomem-hosted/cloud-library";
import { cloudViewerEnabled } from "@/lib/exomem-hosted/cloud-viewer";
import { exomemCheckoutPriceId } from "@/lib/exomem-hosted/paddle-config";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { homeEntry } from "./home-entry";
import { HomeProvider } from "./home-provider";
import styles from "./home.module.css";

export default async function HomeLayout({ children }: { children: ReactNode }) {
  // Each page calls homeEntry() itself because client navigation does not run the layout again.
  const session = await homeEntry();
  const tenantId = session.kind === "owner" ? session.tenantId : null;
  return (
    <div className={`${styles.page} brand-evermatter`} data-alive-surface>
      {session.kind === "recovery" ? (
        children
      ) : (
        <HomeProvider
          priceId={exomemCheckoutPriceId()}
          exportOffered={cloudExportsEnabled()}
          accessLogOffered={process.env.EXOMEM_CLOUD_ACCESS_LOG_ENABLED === "true"}
          channelOn={cloudHomeChannelEnabled()}
          storageOffered={process.env.EXOMEM_CLOUD_STORAGE_ENABLED === "true"}
          statusPageUrl={statusPageUrl()}
          viewerOffered={cloudViewerEnabled()}
          libraryOffered={cloudLibraryEnabled(tenantId)}
          collectionsOffered={cloudCollectionsEnabled(tenantId)}
        >
          {children}
        </HomeProvider>
      )}
    </div>
  );
}
