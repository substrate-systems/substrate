import { productHref } from "@/lib/exomem/product-href";
import Link from "next/link";
import { INVOLVEMENT_LEVELS } from "@/components/exomem/involvement-levels";
import { McpAddressCode } from "@/components/exomem/mcp-address";
import {
  CLAUDE_CODE_PLUGIN_LINES,
  CLIENT_PLATFORM_LISTING_URLS,
} from "@/lib/exomem-hosted/client-platforms";
import { exomemCloudMcpUrlOrNull } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { cloudHomeChannelEnabled } from "@/lib/exomem-hosted/cloud-home-mcp";
import { FIRST_FSL_RELEASE, SERVER_LICENCE_STATEMENT_URL } from "@/lib/exomem-hosted/source-offer";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";
import { Section } from "../../reading/Section";
import { CONNECT } from "./apps";
import { CopyCode } from "./CopyCode";
import { DocsFinder, DocsSearch, DocsStart } from "./DocsFinder";
import { EXPORT_GUIDE_ID } from "./export-guide";

/** Each vendor's own help page for getting the export; Evermatter writes no menu paths. */
const EXPORT_HELP = {
  chatgpt: "https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data",
  claude: "https://support.claude.com/en/articles/9450526-how-can-i-export-my-claude-ai-data",
  evernote:
    "https://help.evernote.com/hc/en-us/articles/209005557-Export-Notes-and-Notebooks-as-ENEX-or-HTML",
  takeout: "https://takeout.google.com",
  takeoutHelp: "https://support.google.com/accounts/answer/3024190",
};

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Documentation",
  description:
    "How to connect Evermatter Cloud to Claude, ChatGPT, or any app that supports MCP, what Evermatter can read and change, and how to disconnect, export, or delete.",
  path: "/exomem/docs",
});

export default function ExomemDocsPage() {
  // Both read at build, as the privacy page does: this page is static.
  const address = exomemCloudMcpUrlOrNull();
  const exportOffered = cloudExportsEnabled();
  // Home shows the levels only while its channel flag is on (design row (u)).
  const levelsOnHome = cloudHomeChannelEnabled();
  const levels = INVOLVEMENT_LEVELS.map((level) => `“${level.label}”`).join(", ");
  const home = <Link href={productHref("/exomem/home")}>Home</Link>;
  const theAddress = address ? (
    <CopyCode text={address}>
      <McpAddressCode address={address} />
    </CopyCode>
  ) : (
    <>the address that {home} shows</>
  );
  return (
    <DocsFinder>
      <ExomemPublicPage
        title="How to connect Evermatter"
        note="Connect and use Evermatter"
        drawing={{ picture: "plug" }}
        search={<DocsSearch />}
        start={<DocsStart address={address} />}
      >
        <Section id={CONNECT.claude} chapter="Connect" title="Connect Claude">
          <p>
            These steps cover Claude on the web, Claude Desktop and Cowork. A connector that you add
            on the web also appears in the Claude mobile apps.
          </p>
          <ol>
            <li>In Claude, open “Customize”, then “Connectors”.</li>
            <li>If Evermatter is in the list, select it.</li>
            <li>
              If Evermatter is not in the list, select “+ Add”, then “Add custom connector”, and
              paste {theAddress}.
            </li>
            <li>Select “Connect”.</li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
          </ol>
          <p>Claude now shows Evermatter as connected, and you can use it in any conversation.</p>
        </Section>

        <Section id={CONNECT.claudeCode} chapter="Connect" title="Connect Claude Code">
          <p>
            The Evermatter plugin adds the connection, the Evermatter skills, and hooks that suggest
            when to search or save. The hooks run on your device and need Python 3 (
            <code>python3</code>
            ).
          </p>
          <ol>
            <li>
              Run <code>{CLAUDE_CODE_PLUGIN_LINES[0]}</code>.
            </li>
            <li>
              Run <code>{CLAUDE_CODE_PLUGIN_LINES[1]}</code>.
            </li>
            <li>
              Run <code>{CLAUDE_CODE_PLUGIN_LINES[2]}</code>, select <code>evermatter</code>, and
              sign in.
            </li>
          </ol>
          <p>
            <code>/mcp</code> now shows <code>evermatter</code> as connected.
          </p>
        </Section>

        <Section id={CONNECT.chatgpt} chapter="Connect" title="Connect ChatGPT">
          <ol>
            <li>
              Open{" "}
              <a href={CLIENT_PLATFORM_LISTING_URLS.openai} target="_blank" rel="noreferrer">
                Evermatter in the ChatGPT plugin directory
              </a>
              .
            </li>
            <li>Select “Connect”.</li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
          </ol>
          <p>
            ChatGPT now shows Evermatter as connected. Codex uses the same plugin from its
            directory.
          </p>
        </Section>

        <Section id={CONNECT.another} chapter="Connect" title="Connect another app">
          <p>Any app that supports remote MCP servers with OAuth sign-in can use Evermatter.</p>
          <ol>
            <li>Open the connector or MCP server settings of your app.</li>
            <li>Add a remote server with {theAddress}.</li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
            <li>On {home}, open “Apps”, select your app, and copy its “Instructions”.</li>
            <li>
              Paste the text where the page says: the instructions of your app, or its rules file,
              such as <code>AGENTS.md</code>.
            </li>
          </ol>
          <p>
            Your app now uses Evermatter. The instructions tell it when to search Evermatter and
            when to save to it.
          </p>
        </Section>

        <Section id="before-you-connect" chapter="Connect" title="Before you connect">
          <p>
            Evermatter is a knowledge base that your AI assistants share. Your assistant uses it to
            find what you decided, the sources behind each decision, and what changed since. It can
            also save new conclusions, sources and evidence, so that your next conversation starts
            from them. Substrate Systems OÜ runs Evermatter Cloud.
          </p>
          <p>
            This page tells you how to connect Evermatter Cloud to your assistant, what Evermatter
            can read and change, and how to stop.
          </p>
          <ul>
            <li>
              You need an Evermatter account. Start on the{" "}
              <Link href={productHref("/exomem")}>Evermatter page</Link> with your email. Evermatter
              Cloud is a monthly subscription.
            </li>
            <li>
              You need no API key. When you connect, your app opens an Evermatter sign-in page, and
              you approve the connection there.
            </li>
            <li>Your app must support remote MCP servers with OAuth sign-in.</li>
            <li>
              On a company workspace, such as Claude Team or Enterprise, an owner or admin may need
              to allow Evermatter first.
            </li>
          </ul>
          {address ? (
            <p>The Evermatter address is {theAddress}. It is the same for every account.</p>
          ) : (
            <p>After you sign in, {home} shows the Evermatter address.</p>
          )}
        </Section>

        <Section id={EXPORT_GUIDE_ID} chapter="Use" title="Bring your exports">
          <p>
            On {home}, select “Add”, then drop or choose the export file. Evermatter turns it into
            pages in your knowledge base.
          </p>
          <ul>
            <li>
              <strong>ChatGPT:</strong> Ask ChatGPT for your data in{" "}
              <a href={EXPORT_HELP.chatgpt} target="_blank" rel="noreferrer">
                OpenAI’s export guide
              </a>
              . It emails you a download link that expires after 24 hours. Add the ZIP file as it
              is. Evermatter makes one page for each conversation.
            </li>
            <li>
              <strong>Claude:</strong> Ask Claude for your data in{" "}
              <a href={EXPORT_HELP.claude} target="_blank" rel="noreferrer">
                Anthropic’s export guide
              </a>
              . It emails you a download link that expires after 24 hours. Add the ZIP file as it
              is. Evermatter makes one page for each conversation.
            </li>
            <li>
              <strong>Evernote:</strong> In the Evernote app for Mac or Windows, export your
              notebook as an <code>.enex</code> file, as{" "}
              <a href={EXPORT_HELP.evernote} target="_blank" rel="noreferrer">
                Evernote’s help page
              </a>{" "}
              describes. Add the file. Evermatter makes one page for each note.
            </li>
            <li>
              <strong>Gmail:</strong> Use{" "}
              <a href={EXPORT_HELP.takeout} target="_blank" rel="noreferrer">
                Google Takeout
              </a>
              , choose only “Mail” and the <code>.zip</code> file type. Google’s archive holds an{" "}
              <code>.mbox</code> file. Add the archive. Evermatter makes one page for each email and
              leaves out Spam and Trash.
            </li>
            <li>
              <strong>Google Photos:</strong> Use{" "}
              <a href={EXPORT_HELP.takeout} target="_blank" rel="noreferrer">
                Google Takeout
              </a>{" "}
              and choose “Google Photos” and the <code>.zip</code> file type;{" "}
              <a href={EXPORT_HELP.takeoutHelp} target="_blank" rel="noreferrer">
                Google’s help page
              </a>{" "}
              explains the steps. Add the archives Google gives you. Evermatter files your photos
              and videos, and keeps the captions that you wrote in Google Photos.
            </li>
          </ul>
        </Section>

        <Section id="reads-and-changes" chapter="Use" title="What Evermatter reads and changes">
          <ul>
            <li>
              <strong>Reads:</strong> Evermatter searches and reads your own knowledge base, and
              returns the notes and sources that answer the question.
            </li>
            <li>
              <strong>Receives:</strong> when your assistant searches, it sends your question and
              short parts of the conversation. Evermatter keeps only what is saved or imported.
            </li>
            <li>
              <strong>Changes:</strong> Evermatter saves notes, sources, evidence, plans and
              corrections when you ask.{" "}
              {levelsOnHome ? (
                <>
                  On {home}, under “Apps”, you set how much each app joins in. That decides how much
                  your assistant saves without asking: {levels}.
                </>
              ) : (
                <>
                  Your assistant can also save without asking when its Evermatter instructions allow
                  it.
                </>
              )}
            </li>
            <li>
              <strong>Corrections:</strong> a correction replaces old knowledge in a visible way.
              Evermatter keeps the old version and marks it as replaced.
            </li>
            <li>
              <strong>Imports:</strong> you can also add your own files with “Add” on {home}.
            </li>
          </ul>
          <p>
            The Evermatter service cannot open files on your device or your other connectors, and it
            does not import your past conversations. In Claude Code, the plugin hooks read the
            current session and Git details, such as the branch and the names of changed files, on
            your device. They use them to suggest when to search or save, and keep their state and
            checkpoints on your device.
          </p>
          <p>
            Your app decides when a tool runs. In Claude, for example, you can set each Evermatter
            tool to ask you first.
          </p>
        </Section>

        <Section id="your-data" chapter="Use" title="Your data">
          <ul>
            <li>Each account has its own storage, which no other account can reach.</li>
            <li>
              We encrypt your knowledge base and its backups at rest, and connections to the service
              in transit.
            </li>
            <li>
              Evermatter Cloud is not end-to-end encrypted. Our servers see your requests and
              answers while they serve them. We hold the keys to your storage, so we could
              deliberately read your content.
            </li>
            <li>We do not use your content to train AI models.</li>
          </ul>
          <p>
            The <Link href={productHref("/exomem/privacy")}>privacy policy</Link> gives the full
            details, including who processes your data, who can access it, and how long we keep it.
          </p>
        </Section>

        <Section id="disconnect" chapter="Leave" title="Disconnect an app">
          <ol>
            <li>On {home}, open “Apps”, select the app, and open its “Connection”.</li>
            <li>Select “Disconnect”, then “Disconnect” again to confirm.</li>
          </ol>
          <p>
            The app can no longer reach your Evermatter. Removing the connector inside the app may
            not end its access on Evermatter’s side. “Disconnect” on Home always does.
          </p>
        </Section>

        <Section id="export" chapter="Leave" title="Export">
          {exportOffered ? (
            <>
              <ol>
                <li>On {home}, open “Settings”, and find “Export everything” under “Your data”.</li>
                <li>Select “Export”, and wait until the export is ready.</li>
                <li>Select “Download”. The download link works for 5 minutes.</li>
              </ol>
              <p>
                You get a ZIP file of your Markdown notes and files. Your connected assistants can
                pause for a short time while the export runs.
              </p>
            </>
          ) : (
            <p>
              To get a copy of your data, ask on the{" "}
              <Link href={productHref("/exomem/support")}>support page</Link>.
            </p>
          )}
        </Section>

        <Section id="delete" chapter="Leave" title="Delete your Evermatter">
          <ol>
            <li>Sign in to Evermatter in your browser.</li>
            <li>On {home}, open “Settings”, and select “Delete Evermatter” under “Your data”.</li>
            <li>Select “Email me to confirm”.</li>
            <li>Open the link in the email in the same browser.</li>
            <li>Select “Permanently delete my Evermatter”.</li>
          </ol>
          <p>
            We delete your knowledge base, its storage and its keys. The privacy policy says what we
            keep for legal duties, and for how long.
          </p>
        </Section>

        <Section id="help" chapter="More" title="Help">
          <p>
            For setup, account or privacy questions, use the{" "}
            <Link href={productHref("/exomem/support")}>support page</Link>.
          </p>
          <p>
            Release {FIRST_FSL_RELEASE} changed the licence for the server, CLI and container images
            to the <a href={SERVER_LICENCE_STATEMENT_URL}>Functional Source License</a>.
          </p>
        </Section>
      </ExomemPublicPage>
    </DocsFinder>
  );
}
