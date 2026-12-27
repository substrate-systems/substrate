import type { Metadata } from "next";
import { ButtonLink } from "@/components/exomem/Button";
import { productHref } from "@/lib/exomem/product-href";
import { JourneyPage } from "./_journey/JourneyPage";
import { notFoundCopy } from "./_journey/copy";
import styles from "./_journey/journey.module.css";
import { StepHeading, StepLink } from "./_journey/parts";
import { WearTheme } from "./wear-theme";

export const metadata: Metadata = { title: notFoundCopy.tab };

/** Evermatter's own "page not found"; every other site here keeps src/app/not-found.tsx. */
export default function ExomemNotFound() {
  return (
    <>
      <WearTheme />
      <JourneyPage kind="stop" stepKey="not-found">
        <StepHeading title={notFoundCopy.title} />
        <div className={styles.actions}>
          <div className={styles.primary}>
            <ButtonLink variant="primary" size="step" href={productHref("/exomem/home")}>
              {notFoundCopy.home}
            </ButtonLink>
          </div>
          <StepLink href={productHref("/exomem")}>{notFoundCopy.main}</StepLink>
        </div>
      </JourneyPage>
    </>
  );
}
