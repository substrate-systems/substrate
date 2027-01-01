import { productHref } from "@/lib/exomem/product-href";
import Link from "next/link";
import { INVOLVEMENT_LEVELS } from "@/components/exomem/involvement-levels";
import { McpAddressCode } from "@/components/exomem/mcp-address";
import { CLIENT_PLATFORM_LISTING_URLS } from "@/lib/exomem-hosted/client-platforms";
import { exomemCloudMcpUrlOrNull } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { cloudHomeChannelEnabled } from "@/lib/exomem-hosted/cloud-home-mcp";
import { FIRST_FSL_RELEASE, SERVER_LICENCE_STATEMENT_URL } from "@/lib/exomem-hosted/source-offer";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";
import { Section } from "../../reading/Section";
import { CONNECT } from "./apps";
import { Command } from "./Command";
import { CHECK_SENTENCE, COMMANDS, REMOVE_MARKETPLACE } from "./commands";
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

/** Where a person adds a custom MCP server to ChatGPT, from OpenAI's own guide. */
const CHATGPT_PLUGINS = "https://chatgpt.com/plugins";
const OWN_COMPUTER_GUIDE =
  "https://github.com/substrate-systems/evermatter/blob/main/QUICKSTART.md";

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Documentation",
  description:
    "How to connect Evermatter to Claude, Claude Code, ChatGPT, Codex, Antigravity, Grok Build, or another MCP app, how to check that it works, and what to do when it does not.",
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
  /** The same address in the steps, where it is the one text to copy. */
  const addressToPaste = address ? (
    <Command text={address} what={address}>
      <McpAddressCode address={address} />
    </Command>
  ) : (
    <> {theAddress}.</>
  );
  const terminalSignIn = (
    <>
      <li>
        Your browser opens Evermatter. If it does not, open the address that the terminal shows.
      </li>
      <li>Sign in with your email, and approve the connection.</li>
    </>
  );
  const pluginNeeds = (
    <p>
      On a Mac, the terminal is the app “Terminal”. The plugin needs <code>git</code> and Python 3;
      on a Mac, <code>xcode-select --install</code> adds both.
    </p>
  );
  return (
    <DocsFinder>
      <ExomemPublicPage
        title="How to connect Evermatter"
        note="Connect and use Evermatter"
        drawing={{ picture: "plug" }}
        search={<DocsSearch />}
        start={
          <DocsStart>
            <p>
              First, <Link href={productHref("/exomem")}>make your Evermatter account</Link>. It is
              a monthly subscription, and you see the price before you pay.
            </p>
          </DocsStart>
        }
      >
        <Section id={CONNECT.claude} chapter="Connect" title="Connect Claude">
          <ol>
            <li>In Claude, open “Customize”, then “Connectors”.</li>
            <li>If Evermatter is in the list, select it.</li>
            <li>
              If Evermatter is not in the list, select “+ Add”, then “Add custom connector”, and
              paste {theAddress}.
            </li>
            <li>If Claude asks for a name, enter “Evermatter”. Then select “Connect”.</li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
          </ol>
          <p>Claude now shows Evermatter as connected, and you can use it in any conversation.</p>
          <p>
            These steps cover Claude on the web, Claude Desktop and Cowork. A connector that you add
            on the web also appears in the Claude mobile apps. On the free Claude plan, you can add
            only one connector of your own.
          </p>
        </Section>

        <Section id={CONNECT.claudeCode} chapter="Connect" title="Connect Claude Code">
          <ol>
            <li>
              Open a terminal, and run this command:
              <Command text={COMMANDS.claudeCode} what="the command for Claude Code" />
            </li>
            {terminalSignIn}
            <li>Start Claude Code again.</li>
          </ol>
          <p>
            Claude Code now uses Evermatter. Type <code>/mcp</code> to see <code>evermatter</code>{" "}
            as connected.
          </p>
          <p>
            The terminal may also ask for a “redirect URL”. You can ignore that: it goes on by
            itself when you approve.
          </p>
          {pluginNeeds}
        </Section>

        <Section id={CONNECT.chatgpt} chapter="Connect" title="Connect ChatGPT">
          <ol>
            <li>
              Open{" "}
              <a href={CLIENT_PLATFORM_LISTING_URLS.openai} target="_blank" rel="noreferrer">
                Evermatter in the ChatGPT plugin directory
              </a>
              . It may still have our old name, Exomem.
            </li>
            <li>Select “Connect”.</li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
          </ol>
          <p>
            In a new conversation, type <code>@</code> and choose this plugin.
          </p>
          <p>
            To let ChatGPT use Evermatter without being asked, open “Apps” on {home}, select
            ChatGPT, and copy its “Instructions”. Paste the text where {home} tells you.
          </p>
          <h3>If the plugin does not open, or ChatGPT does not find Evermatter</h3>
          <p>
            Remove the plugin if you have it, and add Evermatter yourself. This way works in ChatGPT
            on the web. OpenAI documents it for Business, Enterprise and Edu; on a personal account
            it may be missing.
          </p>
          <ol>
            <li>
              In your browser, open{" "}
              <a href={CHATGPT_PLUGINS} target="_blank" rel="noreferrer">
                ChatGPT’s plugins page
              </a>
              . Select the plus button, then “Add custom MCP server”.
            </li>
            <li>
              Enter the name “Evermatter”, the description “My memory”, and this server URL:
              {addressToPaste}
            </li>
            <li>Select “I understand and want to continue”, then “Create as a plugin”.</li>
            <li>Install the new plugin.</li>
            <li>
              When ChatGPT asks, sign in to Evermatter with your email, and approve the connection.
            </li>
          </ol>
          <p>
            If ChatGPT asks how to sign in, choose OAuth. Then start a new conversation, type{" "}
            <code>@</code> and choose Evermatter.
          </p>
        </Section>

        <Section id={CONNECT.codex} chapter="Connect" title="Connect Codex">
          <ol>
            <li>
              Open a terminal, and run this command:
              <Command text={COMMANDS.codex} what="the command for Codex" />
            </li>
            {terminalSignIn}
            <li>
              Start Codex, type <code>/hooks</code>, and trust the Evermatter hooks.
            </li>
          </ol>
          <p>
            Codex now uses Evermatter. The hooks are small programs that remind Codex to search and
            save. After an update of Evermatter, Codex asks you to trust them again.
          </p>
          <p>These steps are for Codex in a terminal, not in the ChatGPT desktop app.</p>
          {pluginNeeds}
        </Section>

        <Section id={CONNECT.antigravity} chapter="Connect" title="Connect Antigravity">
          <ol>
            <li>
              Open a terminal, and run this command:
              <Command text={COMMANDS.antigravity} what="the command for Antigravity" />
            </li>
            <li>
              If the terminal shows no error, start Antigravity again. In the left sidebar, open
              “Plugins”, then “Installed”.
            </li>
            <li>
              Open <code>evermatter</code>, which says “Sign in required”, and sign in.
            </li>
            <li>
              In your browser, sign in to Evermatter with your email, and approve the connection.
            </li>
          </ol>
          <p>
            Antigravity now uses Evermatter. In the Antigravity CLI, type <code>/plugin</code> to
            open the same list.
          </p>
          <p>
            You need the Antigravity app 2.38 or the CLI 1.5.22, or a newer version, on a Mac, on
            Linux, or on Windows with WSL. You also need Python 3. On a Mac, the terminal is the app
            “Terminal”, and <code>xcode-select --install</code> adds Python 3.
          </p>
        </Section>

        <Section id={CONNECT.grokBuild} chapter="Connect" title="Connect Grok Build">
          <ol>
            <li>
              Open a terminal, and run this command:
              <Command text={COMMANDS.grokBuild} what="the command for Grok Build" />
            </li>
            {terminalSignIn}
            <li>Start Grok Build again in the folder of your project.</li>
            <li>
              Type <code>/hooks-trust</code> to trust the folder. Do this once in each project.
            </li>
          </ol>
          <p>
            Grok Build now uses Evermatter. The hooks are small programs that remind it to save, and
            Grok Build runs them only in a folder that you trust.
          </p>
          <p>
            These steps are for Grok Build, the coding agent for the terminal, not for the Grok chat
            app.
          </p>
          {pluginNeeds}
        </Section>

        <Section id={CONNECT.another} chapter="Connect" title="Connect another app">
          <ol>
            <li>Open the connector or MCP server settings of your app.</li>
            <li>
              Add a remote server with this address:
              {addressToPaste}
            </li>
            <li>Sign in to Evermatter with your email, and approve the connection.</li>
          </ol>
          <p>
            Your app now uses Evermatter. Any app that supports remote MCP servers with OAuth
            sign-in can do this.
          </p>
          <p>
            To let your app use Evermatter without being asked, open “Apps” on {home}, select your
            app, and copy its “Instructions”. Paste the text into the instructions of your app, or
            its rules file, such as <code>AGENTS.md</code>.
          </p>
        </Section>

        <Section id="check" chapter="Set up" title="Check that it works">
          <ol>
            <li>Start a new conversation in your app.</li>
            <li>
              Send this sentence:
              <Command text={CHECK_SENTENCE} what="the sentence" />
            </li>
            <li>If the app asks to use Evermatter, allow it.</li>
          </ol>
          <p>
            Your app reads the note back to you. {home}, your page in Evermatter, now shows the app
            under “Apps”.
          </p>
        </Section>

        <Section id="when-it-does-not-work" chapter="Set up" title="When it does not work">
          <h3>The browser did not open, or the sign-in did not finish</h3>
          <p>
            Copy the address that the terminal shows into your browser. If there is none, do the
            steps of your app again. You can run the command as often as you like.
          </p>
          <h3>The terminal shows an error</h3>
          <p>
            Update your app to its newest version, then run the command again. The plugins also need{" "}
            <code>git</code> and Python 3. On a Mac, <code>xcode-select --install</code> adds both.
          </p>
          <p>
            If the error names the marketplace <code>evermatter</code>, remove the old entry first,
            then run the command again.
          </p>
          <ul>
            <li>
              <strong>Claude Code:</strong> run <code>{REMOVE_MARKETPLACE.claudeCode}</code>.
            </li>
            <li>
              <strong>Codex:</strong> run <code>{REMOVE_MARKETPLACE.codex}</code>.
            </li>
          </ul>
          <h3>The code from the email does not arrive or work</h3>
          <p>
            Look in spam. Use the newest email from us, and type its code in the same window that
            asked for it.
          </p>
          <h3>You used the wrong email</h3>
          <p>
            Each email address has its own Evermatter account. On the page that asks you to connect,
            select “Switch account”, and sign in with the right email. If the app is already
            connected, <a href="#disconnect">disconnect it</a> first, then do its steps again.
          </p>
          <h3>Your app still shows Exomem</h3>
          <p>
            Exomem is the old name of Evermatter. Remove Exomem from your app, then do the steps of
            your app again. Everything that you saved stays.
          </p>
          <ul>
            <li>
              <strong>Claude:</strong> remove it in “Customize”, “Connectors”.
            </li>
            <li>
              <strong>ChatGPT:</strong> remove it on ChatGPT’s plugins page. The plugin from
              ChatGPT’s directory may keep the old name for now.
            </li>
            <li>
              <strong>Claude Code:</strong> run <code>claude mcp remove exomem</code>. If the
              terminal says that there is no such server, you have the plugin. It takes the new name
              by itself, and you only do the steps again.
            </li>
            <li>
              <strong>Codex:</strong> run <code>codex mcp remove exomem</code>.
            </li>
          </ul>
          <h3>The app is connected, but Evermatter does not answer</h3>
          <p>
            A new Evermatter needs a few minutes to start. We email you when it is ready. Then start
            a new conversation.
          </p>
          <p>
            If it is still not working, write to us on the{" "}
            <Link href={productHref("/exomem/support")}>support page</Link>.
          </p>
        </Section>

        <Section id="your-own-computer" chapter="Set up" title="Cloud or your own computer?">
          <p>
            The steps above connect <strong>Evermatter Cloud</strong>, which we run for you. If you
            are not sure, use Cloud.
          </p>
          <p>
            You can also run Evermatter on <strong>your own computer</strong>, with Linux or
            Windows. Your notes then stay in a folder on that computer. Evermatter does not run on a
            Mac yet; on a Mac, use Cloud.
          </p>
          <ol>
            <li>
              On Linux, run this command in a terminal:
              <Command text={COMMANDS.ownLinux} what="the command for Linux" />
            </li>
            <li>
              On Windows, run this command in PowerShell instead:
              <Command text={COMMANDS.ownWindows} what="the command for Windows" />
            </li>
            <li>
              Answer the setup questions: it asks for a notes folder, and connects Claude Code.
            </li>
          </ol>
          <p>
            The{" "}
            <a href={OWN_COMPUTER_GUIDE} target="_blank" rel="noreferrer">
              guide on GitHub
            </a>{" "}
            covers the rest.
          </p>
        </Section>

        <Section id="before-you-connect" chapter="Set up" title="Before you connect">
          <p>
            Evermatter is a knowledge base that your AI assistants share. Your assistant uses it to
            find what you decided, the sources behind each decision, and what changed since. It can
            also save new conclusions, sources and evidence, so that your next conversation starts
            from them. Substrate Systems OÜ runs Evermatter Cloud.
          </p>
          <ul>
            <li>
              You need an Evermatter account. Start on the{" "}
              <Link href={productHref("/exomem")}>Evermatter page</Link> with your email. Evermatter
              Cloud is a monthly subscription, and Paddle shows the exact price before you pay.
            </li>
            <li>
              You need no API key. When you connect, your app opens an Evermatter sign-in page, and
              you approve the connection there.
            </li>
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
            does not import your past conversations. In Claude Code, Codex, Antigravity and Grok
            Build, the plugin hooks read the current session on your device. In Claude Code and
            Codex they also read Git details, such as the branch and the names of changed files.
            They use them to suggest when to search or save, and keep their state and checkpoints on
            your device.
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
