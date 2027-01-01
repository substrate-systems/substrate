import base from "./base.module.css";
import styles from "./MusicWords.module.css";
import { AppSays, MemoryNote, YouSay } from "./said";

/** What it does with the music you talk about. Every word of the two chats is invented. */
export function MusicWords() {
  return (
    <section id="music" className={base.section}>
      <div className={`${base.width} ${styles.both}`}>
        <div>
          <h2 className={base.title}>
            It remembers the music you love.
            <br />
            And why.
          </h2>
          <p className={base.lede}>
            Say what you think of a song, a record or a concert, in the app you already talk to, and
            ask it to remember. The next time you ask for music, the app can start from what you
            said.
          </p>
        </div>
        <div className={styles.chats}>
          <div className={styles.chat}>
            <p className={base.mono}>In March, you tell Claude</p>
            <YouSay>
              Remember this: that record was too busy for me. I loved only the quiet song at the
              end.
            </YouSay>
            <AppSays app="claude-ai">
              <MemoryNote>Kept in Evermatter</MemoryNote>
            </AppSays>
          </div>
          <div className={styles.chat}>
            <p className={base.mono}>In June, you ask another app</p>
            <YouSay>Some music for the drive home tonight?</YouSay>
            <AppSays app="another">
              <MemoryNote>From what you said in March</MemoryNote>
              <p>
                That record in March was too busy for you, and you loved the quiet song at the end.
                So: one voice, a piano, and nothing in a hurry.
              </p>
            </AppSays>
          </div>
        </div>
      </div>
    </section>
  );
}
