"use client";

import { useEffect, useId, useRef, useState } from "react";
import { CircleHelp } from "lucide-react";

/**
 * AIDE CONTEXTUELLE « ? » (registre des décisions produit, D-UX-02)
 *
 * Une icône discrète à côté d'un titre. Elle s'ouvre au clic, au clavier (Entrée, Espace) et
 * au toucher, se ferme par Échap, par un clic extérieur ou en quittant le focus. Elle
 * COMPLÈTE le chiffre sans le masquer : définition, utilité, périmètre, période et
 * convention, données et hypothèses, limites. Elle ne remplace pas l'Inspecteur, qui garde le
 * calcul, les sources et l'historique.
 *
 * Aucun survol n'est requis : un écran tactile n'en a pas.
 */
export interface HelpContent {
  definition: string;
  usage?: string;
  scope?: string;
  convention?: string;
  inputs?: string;
  limits?: string;
}

const ROWS: Array<[keyof HelpContent, string]> = [
  ["definition", "Définition"],
  ["usage", "À quoi ça sert"],
  ["scope", "Périmètre"],
  ["convention", "Période et convention"],
  ["inputs", "Données utilisées"],
  ["limits", "Limites"],
];

export function HelpTip({ label, content }: { label: string; content: HelpContent }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  return (
    <span
      className="help-tip"
      ref={root}
      onBlur={(event) => {
        if (!root.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        aria-controls={panelId}
        aria-expanded={open}
        aria-label={`Aide : ${label}`}
        className="help-tip-trigger"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <CircleHelp aria-hidden="true" size={13} />
      </button>
      {open ? (
        <span className="help-tip-panel" id={panelId} role="note">
          <strong>{label}</strong>
          <dl>
            {ROWS.filter(([key]) => content[key]).map(([key, title]) => (
              <div key={key}>
                <dt>{title}</dt>
                <dd>{content[key]}</dd>
              </div>
            ))}
          </dl>
        </span>
      ) : null}
    </span>
  );
}
