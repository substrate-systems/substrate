import { CONTACT } from "@/lib/exomem/contact";
import { EmailAddress } from "./EmailAddress";

/** The address of the people behind Evermatter; `plain` where it stands inside a button. */
export function ContactAddress({ plain }: { plain?: boolean }) {
  return <EmailAddress {...CONTACT} plain={plain} />;
}
