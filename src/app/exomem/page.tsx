import type { CSSProperties } from "react";
import Link from "next/link";
import { AppMark } from "@/components/exomem/AppMark";
import { McpAddressCode } from "@/components/exomem/mcp-address";
import { PointFieldProvider } from "@/components/exomem/point-field/PointFieldProvider";
import {
  DEFAULT_CLOUD_CANCELLED_RETENTION_DAYS,
  exomemCloudMcpUrlOrNull,
} from "@/lib/exomem-hosted/cloud-config";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { productHref } from "@/lib/exomem/product-href";
import { productPageUrl } from "@/lib/exomem/product-site";
import { breadcrumbJsonLd, siteConfig } from "@/lib/seo";
import { Anything } from "./landing/Anything";
import base from "./landing/base.module.css";
import { Chats } from "./landing/Chats";
import closing from "./landing/closing.module.css";
import { CopyLine } from "./landing/CopyLine";
import { Does } from "./landing/Does";
import { EmailStart } from "./landing/EmailStart";
import { End } from "./landing/End";
import { Graph } from "./landing/Graph";
import { Header } from "./landing/Header";
import { Hero } from "./landing/Hero";
import { LandingSession } from "./landing/LandingSession";
import { proofFigures } from "./landing/proof";
import recallBenchmarks from "./landing/recall-benchmarks.json";
import { Reveal } from "./landing/Reveal";
import { SameQuestion } from "./landing/SameQuestion";
import { Year } from "./landing/Year";

// What a search result says about the page.
const DESCRIPTION =
  "The knowledge base all your assistants share, in every session. When something changes, Evermatter keeps what was true, why it changed and what replaced it.";
const proof = proofFigures(recallBenchmarks);

export const metadata = buildExomemMetadata({
  // Retargeted 2026-07-25 against measured demand: "mcp memory server" (KD 22) and
  // "markdown knowledge base" (KD 8) are both reachable at this domain's authority,
  // where "agent memory" (KD 33+) is not. Kept to 60 characters — the site audit
  // flagged over-long titles elsewhere.
  title: "Evermatter — MCP memory server for a Markdown knowledge base",
  description: DESCRIPTION,
  path: "/exomem",
});

const GITHUB = "https://github.com/substrate-systems/evermatter";
const PYPI = "https://pypi.org/project/evermatter/";

const softwareJsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "Evermatter",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Windows, Linux",
  description: `Source-available MCP memory server over a Markdown knowledge base you own — a plain folder or an Obsidian vault. Hybrid keyword and vector retrieval, sub-second at ${proof.scaleNotes} notes, measured, with local OCR, ASR, and image indexing.`,
  url: productPageUrl("/exomem"),
  downloadUrl: PYPI,
  installUrl: PYPI,
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "EUR",
    availability: "https://schema.org/InStock",
  },
  author: {
    "@type": "Organization",
    name: siteConfig.name,
    url: siteConfig.url,
  },
  license: `${GITHUB}/blob/main/LICENSE`,
  sameAs: [GITHUB, PYPI],
  // SoftwareApplication does not carry `codeRepository` or `programmingLanguage`; both
  // belong to SoftwareSourceCode, and emitting them here invalidated the entire item.
  isBasedOn: {
    "@type": "SoftwareSourceCode",
    name: "Evermatter",
    description:
      "Source-available MCP server exposing a Markdown or Obsidian vault as a governed, searchable knowledge substrate.",
    codeRepository: GITHUB,
    programmingLanguage: "Python",
    license: "https://spdx.org/licenses/FSL-1.1-ALv2.html",
  },
};

// One item: the landing page is the product site's root, and the parent site is another site.
const breadcrumb = breadcrumbJsonLd([{ name: "Evermatter", url: productPageUrl("/exomem") }]);

const external = { target: "_blank", rel: "noopener noreferrer" } as const;

/** The apps that step three names; any other MCP app connects too. */
const APPS = ["claude-ai", "chatgpt", "claude-code"] as const;

function days(count: number): string {
  return `${count} ${count === 1 ? "day" : "days"}`;
}

export default function ExomemPage() {
  // This page is static, so it reads the settings at build, and a change of one takes a deploy.
  // The export is promised only while Home offers it.
  const exportOffered = cloudExportsEnabled();
  const mcpAddress = exomemCloudMcpUrlOrNull();
  const kept = days(DEFAULT_CLOUD_CANCELLED_RETENTION_DAYS);

  const steps = [
    { title: "Your email", detail: "No password", start: true },
    { title: "Your plan", detail: "Monthly, cancel any time" },
    { title: "Your AI app", detail: "Connect it once", apps: true },
    { title: "Just talk", detail: "It remembers from here" },
  ];
  const owned = [
    { title: "A space of your own", detail: "Encrypted, and no other account can reach it" },
    ...(exportOffered
      ? [{ title: "Take it with you", detail: "Export everything, whenever you like" }]
      : []),
    { title: "A card can fail", detail: "You can still read all of it" },
    {
      title: "Leaving is easy",
      detail: exportOffered
        ? `${kept} to take your things after you cancel`
        : `Everything is kept for ${kept}, read-only, after you cancel`,
    },
  ];

  return (
    <LandingSession className={`brand-evermatter ${base.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }}
      />
      <PointFieldProvider>
        <Header />
        {/* The ids that begin with "lp-", and "how-it-works", are the fragments of the page before
            this one; links to them still land on the section that says the same. */}
        <main className={base.above}>
          <Hero />
          <Chats />
          <SameQuestion />
          <Year />
          <Anything />
          <div id="how-it-works" />
          <div id="lp-true" />
          <Does />
          <Graph />
          <div id="lp-doors" />
          <section id="start" className={closing.start}>
            <div className={base.width}>
              <h2 className={base.title}>Three steps, then just talk</h2>
              <Reveal as="ol" className={closing.steps} current="li">
                {steps.map(({ title, detail, start, apps }, index) => (
                  <li
                    key={title}
                    className={closing.step}
                    data-number={index < steps.length - 1 ? index + 1 : ""}
                    style={{ "--i": index } as CSSProperties}
                  >
                    <b>{title}</b>
                    <span>{detail}</span>
                    {start && (
                      <div className={closing.stepAction}>
                        <EmailStart />
                      </div>
                    )}
                    {apps && (
                      <div className={closing.apps}>
                        {APPS.map((app) => (
                          <span key={app}>
                            <AppMark app={app} />
                            {CLIENT_FAMILY_NAMES[app]}
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </Reveal>
            </div>
          </section>
          <div id="lp-cloud" />
          <section id="yours" className={base.section}>
            <div className={base.width}>
              <h2 className={base.title}>We run it. You own it.</h2>
              <ul className={closing.owned} style={{ "--count": owned.length } as CSSProperties}>
                {owned.map(({ title, detail }) => (
                  <li key={title}>
                    <b>{title}</b>
                    {detail}
                  </li>
                ))}
              </ul>
              <Link
                href={productHref("/exomem/privacy")}
                className={`${base.link} ${closing.more}`}
              >
                What we can and can’t see
              </Link>
            </div>
          </section>
          <div id="lp-proof" />
          <section id="dev" className={base.section}>
            <div className={base.width}>
              <div className={closing.own}>
                <div>
                  <h3 className={base.headline}>Rather run it yourself?</h3>
                  <p className={base.mono}>Free, source available, plain Markdown files</p>
                  <nav aria-label="Run it yourself">
                    <Link href={productHref("/exomem/docs")} className={base.link}>
                      Docs
                    </Link>
                    <Link href={productHref("/exomem/benchmarks")} className={base.link}>
                      Benchmarks
                    </Link>
                    <a href={GITHUB} {...external} className={base.link}>
                      GitHub
                    </a>
                  </nav>
                </div>
                <div>
                  <CopyLine label="On your own computer" text="pip install evermatter" />
                  {mcpAddress && (
                    <CopyLine label="Evermatter Cloud, for any MCP app" text={mcpAddress}>
                      <McpAddressCode address={mcpAddress} />
                    </CopyLine>
                  )}
                </div>
              </div>
            </div>
          </section>
          <End />
        </main>
        <footer className={closing.footer}>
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
              <a href={GITHUB} {...external} className={base.link}>
                GitHub
              </a>
            </nav>
            <span className={`${base.mono} ${closing.copyright}`}>
              © {new Date().getFullYear()} Substrate Systems OÜ
            </span>
          </div>
        </footer>
      </PointFieldProvider>
    </LandingSession>
  );
}
