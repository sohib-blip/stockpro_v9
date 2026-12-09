import { type Locale, translateWithPack } from "../i18n";
import fr from "./fr";
import nl from "./nl";

// Loads every language at once: for tests and server code. Screens go through
// PreferencesProvider, which downloads only the language in use.
export function translateUiText(locale: Locale, source: string) {
  return translateWithPack(locale === "en" ? null : { fr, nl }[locale], source);
}
