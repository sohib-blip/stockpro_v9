export const LOCALES = ["en", "fr", "nl"] as const;
export type Locale = (typeof LOCALES)[number];
export type TranslatedLocale = Exclude<Locale, "en">;

export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  fr: "Français",
  nl: "Nederlands",
};

export type DynamicRule = [RegExp, string | ((...groups: string[]) => string)];

// One language: exact texts, then patterns for texts that carry values.
export type TranslationPack = {
  dictionary: Record<string, string>;
  rules: (term: (text: string) => string) => DynamicRule[];
};

const builtRules = new WeakMap<TranslationPack, DynamicRule[]>();

function translateDynamic(pack: TranslationPack, value: string) {
  let rules = builtRules.get(pack);
  if (!rules) {
    rules = pack.rules((text) => translateWithPack(pack, text));
    builtRules.set(pack, rules);
  }

  for (const [pattern, replacement] of rules) {
    const match = value.match(pattern);
    if (!match) continue;
    return typeof replacement === "string"
      ? value.replace(pattern, replacement)
      : replacement(...(match.slice(1) as string[]));
  }
  return value;
}

// The source texts are English, so no pack means the text stays as it is.
export function translateWithPack(pack: TranslationPack | null, source: string) {
  if (!pack || !source) return source;
  const leading = source.match(/^\s*/)?.[0] ?? "";
  const trailing = source.match(/\s*$/)?.[0] ?? "";
  const value = source.trim();
  if (!value) return source;
  const translated = pack.dictionary[value] ?? translateDynamic(pack, value);
  return `${leading}${translated}${trailing}`;
}

const packLoads = new Map<TranslatedLocale, Promise<TranslationPack>>();

// Each language is its own download, so screens only fetch the one in use.
export function loadTranslationPack(locale: TranslatedLocale) {
  let load = packLoads.get(locale);
  if (!load) {
    load = (locale === "fr" ? import("./translations/fr") : import("./translations/nl")).then(
      (module) => module.default
    );
    // A failed download (network cut) is tried again on the next request.
    load.catch(() => packLoads.delete(locale));
    packLoads.set(locale, load);
  }
  return load;
}
