import { defineConfig } from "cf/config";

// Butler landing page — assets-only Worker served at https://butler.ironvale.llc
// Deploy from this directory: cf deploy .
export default defineConfig({
  worker: {
    name: "butler-landing",
    compatibilityDate: "2026-10-01",
  },
});
