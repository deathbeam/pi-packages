import { initTheme } from "@earendil-works/pi-coding-agent";

// The theme is a global singleton: the markdown renderer colors its rows from it.
initTheme("dark");

/** Every token renders as plain text, so assertions read the visible output directly. */
export const plainTheme: any = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

export const keyHint = (_keybinding: string, description: string) => `«key»${description}`;
