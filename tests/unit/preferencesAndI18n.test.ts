import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCALES, loadTranslationPack, translateWithPack } from "../../lib/i18n";
import { translateUiText } from "../../lib/translations";

describe("theme and language preferences", () => {
  it("supports English, French and Dutch without changing the English default", () => {
    expect(LOCALES).toEqual(["en", "fr", "nl"]);
    expect(translateUiText("en", "Supply Orders")).toBe("Supply Orders");
    expect(translateUiText("fr", "Supply Orders")).toBe(
      "Commandes d’approvisionnement"
    );
    expect(translateUiText("nl", "Supply Orders")).toBe("Bevoorradingsorders");
  });

  it("translates operational and dynamic interface labels", () => {
    expect(translateUiText("fr", "Confirm Outbound")).toBe(
      "Confirmer la sortie"
    );
    expect(translateUiText("nl", "Customer Returns")).toBe("Klantretouren");
    expect(translateUiText("fr", "Page 3")).toBe("Page 3");
    expect(translateUiText("nl", "Floor 6")).toBe("Verdieping 6");
    expect(translateUiText("fr", "Inbound completed")).toBe("Entrée terminée");
    expect(translateUiText("nl", "Dismiss notification")).toBe(
      "Melding sluiten"
    );
    expect(
      translateUiText(
        "fr",
        "47 devices shipped · SHIP-4471. Stock and history are up to date."
      )
    ).toBe(
      "47 appareil(s) expédié(s) · SHIP-4471. Le stock et l’historique sont à jour."
    );
    expect(translateUiText("fr", "Most shipped devices")).toBe(
      "Appareils les plus expédiés"
    );
    expect(translateUiText("fr", "View full ranking")).toBe(
      "Voir le classement complet"
    );
    expect(translateUiText("fr", "View all")).toBe("Voir tout");
    expect(translateUiText("nl", "View all")).toBe("Alles bekijken");
    expect(translateUiText("fr", "IMEI Search")).toBe("Recherche IMEI");
    expect(translateUiText("nl", "Not found")).toBe("Niet gevonden");
    expect(translateUiText("nl", "Complete shipped device ranking")).toBe(
      "Volledige ranglijst van verzonden apparaten"
    );
    expect(
      translateUiText("nl", "3 low · 2 empty — see tables below")
    ).toBe("3 laag · 2 leeg — zie de tabellen hieronder");
    expect(
      translateUiText(
        "fr",
        "All 750 IMEIs from this spreadsheet already exist in stock. Nothing will be imported and no history entry will be created."
      )
    ).toBe(
      "Les 750 IMEI de ce fichier sont déjà en stock. Aucun élément ne sera importé et aucune entrée d’historique ne sera créée."
    );
    expect(
      translateUiText(
        "nl",
        "12 existing IMEIs will be skipped and 3 new IMEIs will be imported."
      )
    ).toBe(
      "12 bestaande IMEI's worden overgeslagen en 3 nieuwe IMEI's worden geïmporteerd."
    );
    expect(translateUiText("fr", "Daily Picking Summary")).toBe(
      "Résumé quotidien de préparation"
    );
    expect(translateUiText("nl", "Picking Summary · 8")).toBe(
      "Pickoverzicht · 8"
    );
    expect(translateUiText("fr", "Short by 4")).toBe("Manque de 4");
  });

  it("translates the inbound rejected rows preview", () => {
    expect(translateUiText("fr", "Import blocked: 3 rows rejected")).toBe(
      "Import bloqué : 3 ligne(s) rejetée(s)"
    );
    expect(translateUiText("nl", "Import blocked: 1 row rejected")).toBe(
      "Import geblokkeerd: 1 rij(en) geweigerd"
    );
    expect(translateUiText("fr", "Invalid IMEI: 14 digits instead of 15")).toBe(
      "IMEI invalide : 14 chiffre(s) au lieu de 15"
    );
    expect(translateUiText("nl", "Duplicate IMEI (already on row 12)")).toBe(
      "Dubbel IMEI (al op rij 12)"
    );
    expect(translateUiText("fr", "2 duplicate IMEIs in this file")).toBe(
      "2 IMEI en double dans ce fichier"
    );
    expect(translateUiText("nl", "1 duplicate IMEI in this file")).toBe(
      "1 dubbel IMEI in dit bestand"
    );
    expect(translateUiText("fr", "Missing box number")).toBe("Numéro de carton manquant");
    expect(translateUiText("nl", "Value read")).toBe("Gelezen waarde");
  });

  it("translates the Dispatch Planning screen and its counted sentences", () => {
    expect(translateUiText("fr", "Dispatch Planning")).toBe(
      "Planification des expéditions"
    );
    expect(translateUiText("nl", "Dispatch History")).toBe("Verzendgeschiedenis");
    expect(translateUiText("fr", "Confirm the dispatch")).toBe(
      "Confirmer l’expédition"
    );
    expect(translateUiText("nl", "Clear Preview")).toBe("Voorbeeld wissen");
    expect(translateUiText("fr", "Undo this dispatch batch?")).toBe(
      "Annuler ce lot d’expédition ?"
    );
    expect(
      translateUiText("fr", "2 packaging issues block confirmation")
    ).toBe("2 problème(s) d’emballage bloque(nt) la confirmation");
    expect(translateUiText("nl", "7 packages · 1 format")).toBe(
      "7 verpakkingen · 1 formaat/formaten"
    );
    expect(
      translateUiText(
        "fr",
        "5 orders were grouped by Order ID. 3 required accessories were added to the volume calculation. 2 orders already deducted earlier are ignored. Review the packaging deduction before confirming."
      )
    ).toBe(
      "5 commande(s) regroupée(s) par n° de commande. 3 accessoire(s) nécessaire(s) ajouté(s) au calcul du volume. 2 commande(s) déjà retirée(s) avant ignorée(s). Vérifiez le retrait des emballages avant de confirmer."
    );
    expect(translateUiText("nl", "1 order · 3 devices")).toBe(
      "1 bestelling(en) · 3 toestellen"
    );
  });

  it("translates captured terms inside dynamic sentences", () => {
    expect(translateUiText("fr", "Confirm 3 Damaged Returns")).toBe(
      "Confirmer 3 retour(s) — Endommagé"
    );
    expect(
      translateUiText(
        "nl",
        "Disposed return recorded: 2 IMEIs logged with no stock change."
      )
    ).toBe(
      "Retour \"Afgevoerd\" geregistreerd: 2 IMEI's vastgelegd zonder voorraadwijziging."
    );
    expect(
      translateUiText("fr", "5 IMEIs imported · 0 skipped · Manual inbound")
    ).toBe("5 IMEI importés · 0 ignorés · Entrée manuelle");
    expect(translateUiText("nl", "Every Monday")).toBe("Elke maandag");
    expect(
      translateUiText("fr", "1 box moved to Cabinet. History is up to date.")
    ).toBe("1 carton(s) transféré(s) vers Cabinet. L’historique est à jour.");
  });

  it("renders counted sentences as one text node so they can be translated", () => {
    // React renders "Users ({n})" as three text nodes; the DOM translator only
    // sees whole text nodes, so these sentences must stay template literals.
    const read = (...parts: string[]) =>
      readFileSync(join(process.cwd(), ...parts), "utf8");
    expect(read("app", "(app)", "dashboard", "page.tsx")).toContain(
      "{`Showing ${visibleAccessories.length} of ${filteredAccessories.length} inventory items`}"
    );
    expect(read("app", "(app)", "admin", "page.tsx")).toContain(
      "{`Users (${users.length})`}"
    );
    expect(read("app", "(app)", "nrd", "page.tsx")).toContain(
      "{`Last ${history.length} activities`}"
    );
    expect(read("app", "(app)", "labels", "page.tsx")).toContain(
      "{`Download all labels — PDF (${labels.length})`}"
    );
  });

  it("keeps the StockPro name out of the translation", () => {
    // "Stock" is translated on its own ("Voorraad"), which turned the logo
    // into "VoorraadPro" in Dutch.
    const logo = readFileSync(
      join(process.cwd(), "components", "BrandLogo.tsx"),
      "utf8"
    );
    const provider = readFileSync(
      join(process.cwd(), "components", "PreferencesProvider.tsx"),
      "utf8"
    );
    expect(logo).toContain('className="stockpro-brand-name" translate="no"');
    expect(provider).toContain(`closest('[translate="no"]')`);
    expect(translateUiText("nl", "Stock")).toBe("Voorraad");
    expect(translateUiText("fr", "Device inventory")).toBe("Stock d’appareils");
  });

  it("persists device-local theme and locale choices", () => {
    const provider = readFileSync(
      join(process.cwd(), "components", "PreferencesProvider.tsx"),
      "utf8"
    );
    const layout = readFileSync(join(process.cwd(), "app", "layout.tsx"), "utf8");

    expect(provider).toContain('localStorage.setItem("stockpro-theme", theme)');
    expect(provider).toContain('localStorage.setItem("stockpro-locale", locale)');
    expect(layout).toContain('data-theme="light"');
  });

  it("downloads each language on its own and keeps English without one", async () => {
    expect(translateWithPack(null, "Sign in")).toBe("Sign in");

    const french = await loadTranslationPack("fr");
    expect(loadTranslationPack("fr")).toBe(loadTranslationPack("fr"));
    expect(translateWithPack(french, " Sign in ")).toBe(" Se connecter ");
    expect(translateWithPack(french, "Aanmelden")).toBe("Aanmelden");
    expect(
      translateWithPack(french, "5 IMEIs imported · 0 skipped · Manual inbound")
    ).toBe("5 IMEI importés · 0 ignorés · Entrée manuelle");

    const dutch = await loadTranslationPack("nl");
    expect(translateWithPack(dutch, "Sign in")).toBe("Aanmelden");
  });
});
