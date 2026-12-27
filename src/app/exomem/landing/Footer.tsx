import Link from "next/link";
import type { ReactNode } from "react";
import { productHref } from "@/lib/exomem/product-href";
import base from "./base.module.css";
import styles from "./Footer.module.css";

/** The foot of every public page. `children` are links that only some pages add. */
export function Footer({ children }: { children?: ReactNode }) {
  return (
    <footer className={styles.footer}>
      <div className={base.width}>
        <nav aria-label="Evermatter pages">
          <Link href={productHref("/exomem/docs")} className={base.link}>
            Docs
          </Link>
          <Link href={productHref("/exomem/privacy")} className={base.link}>
            Privacy
          </Link>
          <Link href={productHref("/exomem/terms")} className={base.link}>
            Terms
          </Link>
          <Link href={productHref("/exomem/support")} className={base.link}>
            Support
          </Link>
          {children}
          <a
            href="https://github.com/substrate-systems/evermatter"
            target="_blank"
            rel="noopener noreferrer"
            className={base.link}
          >
            GitHub
          </a>
        </nav>
        <span className={`${base.mono} ${styles.copyright}`}>
          © {new Date().getFullYear()} Substrate Systems OÜ
        </span>
      </div>
    </footer>
  );
}
