// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

export type ThemeId = "neon-aurora" | "emerald" | "inferno" | "stealth" | "deep-ocean" | "void";

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  tagline: string;
  logo: string;
  primaryColor: string;
  swatches: string[];
}

export const THEMES: ThemeDefinition[] = [
  {
    id: "neon-aurora",
    name: "Aurora",
    tagline: "Anodized obsidian & calibrated iris",
    logo: "/themes/neon-aurora.png",
    primaryColor: "#8270f5",
    swatches: ["#8270f5", "#4b3ac0", "#1c1c26", "#0d0d12"],
  },
  {
    id: "emerald",
    name: "Jade",
    tagline: "Pine slate & glare-free jade",
    logo: "/themes/emerald.png",
    primaryColor: "#35b080",
    swatches: ["#35b080", "#1b6c4c", "#18231f", "#0a100e"],
  },
  {
    id: "inferno",
    name: "Ember",
    tagline: "Warm basalt & muted ember",
    logo: "/themes/inferno.png",
    primaryColor: "#dc7848",
    swatches: ["#dc7848", "#8e401c", "#221b19", "#110e0d"],
  },
  {
    id: "stealth",
    name: "Graphite",
    tagline: "Matte graphite & brushed titanium",
    logo: "/themes/stealth.png",
    primaryColor: "#ccd3de",
    swatches: ["#ccd3de", "#6d7584", "#1c1f24", "#0d0e10"],
  },
  {
    id: "deep-ocean",
    name: "Abyss",
    tagline: "Abyssal slate & calibrated cobalt",
    logo: "/themes/deep-ocean.png",
    primaryColor: "#5595f2",
    swatches: ["#5595f2", "#2556a2", "#18202e", "#0a0e15"],
  },
  {
    id: "void",
    name: "Amethyst",
    tagline: "Dusk amethyst & soft ultraviolet",
    logo: "/themes/void.png",
    primaryColor: "#ba74e3",
    swatches: ["#ba74e3", "#6e3392", "#20192a", "#0f0c14"],
  },
];

export function getThemeDefinition(id?: string): ThemeDefinition {
  return THEMES.find((t) => t.id === id) || THEMES[0];
}

export function getThemeLogo(id?: string): string {
  return getThemeDefinition(id).logo;
}
