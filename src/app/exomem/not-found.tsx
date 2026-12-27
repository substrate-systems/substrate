import { ButtonLink } from "@/components/exomem/Button";
import { notFoundLinks } from "@/lib/exomem/product-site";
import { JourneyPage } from "./_journey/JourneyPage";
import { notFoundCopy } from "./_journey/copy";
import styles from "./_journey/journey.module.css";
import { StepHeading, StepLink } from "./_journey/parts";
import { WearTheme } from "./wear-theme";

/** Evermatter's own "page not found"; every other site here keeps src/app/not-found.tsx. */
export default function ExomemNotFound() {
  const { home, main, source } = notFoundLinks();
  return (
    <>
      <WearTheme />
      <JourneyPage kind="stop" stepKey="not-found" mainPage={main} sourcePage={source}>
        <StepHeading title={notFoundCopy.title} />
        <div className={styles.actions}>
          <div className={styles.primary}>
            <ButtonLink variant="primary" size="step" href={home}>
              {notFoundCopy.home}
            </ButtonLink>
          </div>
          <StepLink href={main}>{notFoundCopy.main}</StepLink>
        </div>
      </JourneyPage>
    </>
  );
}
