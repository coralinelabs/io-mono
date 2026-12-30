import { lang } from "../src/i18n.ts";

export interface Specimen {
  id: string;
  title: string;
  keywords: string;
  wide?: boolean;
  render(root: HTMLElement): void | (() => void);
}

export function tr(en: string, ru: string, zh: string): string {
  return { en, ru, zh }[lang];
}
