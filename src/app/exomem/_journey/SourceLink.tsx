import phone from "@/components/exomem/phone.module.css";
import { productHref } from "@/lib/exomem/product-href";
import { sourceCopy } from "./copy";
import styles from "./journey.module.css";

/** At the foot of each step: the way to the whole source offer. It opens beside the step. */
export function SourceLink({ href = productHref("/exomem/source") }: { href?: string }) {
  return (
    <a
      className={`${styles.source} ${phone.hitArea}`}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-field-clear
    >
      {sourceCopy.title}
    </a>
  );
}
