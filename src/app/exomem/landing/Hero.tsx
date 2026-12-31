"use client";

import Link from "next/link";
import { useRef } from "react";
import { useDrawing } from "@/components/exomem/point-field/PointFieldProvider";
import { looseWeb } from "@/components/exomem/point-field/drawings/loose-web";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import { productHref } from "@/lib/exomem/product-href";
import base from "./base.module.css";
import { EmailStart } from "./EmailStart";
import styles from "./Hero.module.css";

export function Hero() {
  const hero = useRef<HTMLElement>(null);
  useDrawing((field) =>
    looseWeb(field, {
      element: hero.current!,
      clear: () => hero.current!.querySelectorAll("[data-clear]"),
    })
  );
  return (
    <section ref={hero} className={styles.hero}>
      <h1 className={`${base.display} ${styles.title}`}>
        <span className={base.line} data-clear>
          Tell your AI once.{" "}
        </span>
        <span className={base.line} data-clear>
          It remembers for good.
        </span>
      </h1>
      <p className={`${base.lede} ${styles.lede}`} data-clear>
        Evermatter is the memory and knowledge behind the AI app you already use. Say it, or drop in
        a file, and it is there whenever you ask.
      </p>
      <div className={`${base.actions} ${styles.actions}`} data-clear>
        <EmailStart />
        <span className={styles.worksWith}>
          <span>
            Works with {CLIENT_FAMILY_NAMES["claude-ai"]}, {CLIENT_FAMILY_NAMES.chatgpt} and more
          </span>
          <Link href={productHref("/exomem/docs")} className={base.link}>
            See how to connect your app
          </Link>
        </span>
      </div>
    </section>
  );
}
